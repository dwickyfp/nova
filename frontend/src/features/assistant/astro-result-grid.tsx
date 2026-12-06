import { ChartColumn, Ellipsis } from "lucide-react";
import { cn } from "@/lib/utils";

type Cell = string | number | boolean | null | undefined;

const NUMERIC = /^-?\d+(\.\d+)?$/;

function isNumeric(value: Cell): boolean {
  return typeof value === "number" || (typeof value === "string" && NUMERIC.test(value.trim()));
}

/** "45120882400" → "45,120,882,400"; "4610204.1" keeps two decimals, as the editor grid does. */
function decimalsOf(value: Cell): number {
  const text = String(value ?? "").trim();
  return text.includes(".") ? Math.max(2, text.split(".")[1].length) : 0;
}

/** `columnDecimals` lines a column up: 3741880 reads 3,741,880.00 beside 4,610,204.10. */
export function formatCell(value: Cell, columnDecimals = 0): string {
  if (value === null || value === undefined) return "NULL";
  if (!isNumeric(value)) return String(value);
  const text = String(value).trim();
  const decimals = Math.max(decimalsOf(value), columnDecimals);
  const number = Number(text);
  if (!Number.isFinite(number)) return text;
  return number.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * The result grid inside Astro's tool and code cards (kit `resultGrid`): a
 * 30 px subtle header with a type glyph (# for numbers, Aa for text), the
 * column name and a quiet ⋯; a 40 px row number column; rows of 24 px in a
 * tool card and 26 px in a code card, numbers right-aligned and tabular.
 */
export function AstroResultGrid({
  columns,
  rows,
  rowHeight = 24,
  label,
}: {
  columns: string[];
  rows: Cell[][];
  rowHeight?: 24 | 26;
  label?: string;
}) {
  const numeric = columns.map((_, index) => rows.length > 0 && rows.every((row) => row[index] === null || isNumeric(row[index])));
  const decimals = columns.map((_, index) =>
    numeric[index] ? Math.max(0, ...rows.map((row) => (row[index] === null ? 0 : decimalsOf(row[index])))) : 0,
  );
  return (
    <div className="min-w-0 overflow-x-auto">
      <table aria-label={label} className="w-full min-w-full table-fixed border-collapse">
        <colgroup>
          <col className="w-10" />
          {columns.map((column, index) => <col key={column} className={rowHeight === 26 && columns.length === 2 && index === 1 ? "w-[120px]" : undefined} />)}
        </colgroup>
        <thead>
          <tr className="h-[30px] border-b border-border bg-subtle">
            <th scope="col" className="border-e border-divider px-2 text-end">
              <ChartColumn aria-hidden="true" className="ms-auto size-3 text-muted-foreground" />
              <span className="sr-only">Row</span>
            </th>
            {columns.map((column, index) => (
              <th key={column} scope="col" className="border-e border-divider px-2 font-normal last:border-e-0">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span aria-hidden="true" className="type-caption text-muted-foreground">{numeric[index] ? "#" : "Aa"}</span>
                  <span className="min-w-0 flex-1 truncate text-start type-caption text-ink-secondary">{column}</span>
                  <Ellipsis aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className={cn("border-b border-divider last:border-b-0", rowHeight === 24 ? "h-6" : "h-[26px]")}>
              <td className="border-e border-divider px-2 text-end type-caption text-muted-foreground tabular-nums">{rowIndex + 1}</td>
              {columns.map((column, index) => {
                const value = row[index];
                return (
                  <td
                    key={column}
                    className={cn(
                      "truncate border-e border-divider px-2 type-body last:border-e-0",
                      numeric[index] ? "text-end tabular-nums" : "text-start",
                      value === null || value === undefined ? "text-disabled" : "text-foreground",
                    )}
                  >
                    {formatCell(value, decimals[index])}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
