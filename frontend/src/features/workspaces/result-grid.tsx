import { memo, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Calendar,
  ChartColumn,
  Check,
  Copy,
  DollarSign,
  Ellipsis,
  EyeOff,
  Funnel,
  Type,
} from "./icons";
import { toast } from "sonner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CURRENCIES, withFormat, type ColumnFormat } from "./column-format";
import { cn } from "@/lib/utils";
import {
  columnDistribution,
  columnKind,
  decimalScale,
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
 * Width of a header label in the 11 px caption face, from fixed per-character
 * widths so a column does not change size when the web font finishes loading.
 */
function captionWidth(text: string) {
  let width = 0;
  for (const char of text) width += /[A-Z]/.test(char) ? 7 : /[a-z0-9]/.test(char) ? 6 : 5.5;
  return width;
}

/**
 * A header cell around its label: 8 px padding each side, the type glyph,
 * the column menu and the two 6 px gaps (kit `resultGrid`).
 */
const HEADER_CHROME = 47;

/**
 * Frame 03 (notebook output): a number column whose values are five
 * characters or fewer takes its header's width, in 10 px steps and at least
 * 90 px (CHURN_RATE 120, SEATS 90).
 */
export function headerFitWidth(label: string) {
  return Math.max(90, Math.ceil((captionWidth(label) + HEADER_CHROME) / 10) * 10);
}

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
  hiddenColumns,
  onHideColumn,
  onFilterColumn,
  onChartColumn,
  minWidth,
  narrow = false,
  formats,
  onFormatColumn,
}: {
  /** Number columns' formats by name (02h): money or percent. */
  formats?: Readonly<Record<string, ColumnFormat>>;
  /** Sets a number column's format from its ⋯ menu. */
  onFormatColumn?: (column: string, format: ColumnFormat) => void;
  /** In an editor group beside another (02s): number columns of 84, 92 or 112 px. */
  narrow?: boolean;
  /** The narrowest the grid gets; text columns share the extra (notebook output, frame 03: 418). */
  minWidth?: number;
  /** The SQL type of each column: its glyph, alignment, decimal places and menu label. */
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
  /** Columns the person hid from the Columns menu or a column's menu. */
  hiddenColumns?: ReadonlySet<number>;
  onHideColumn?: (column: number) => void;
  /** Opens the value filter for a column, anchored to its header cell. */
  onFilterColumn?: (column: number, anchor: HTMLElement) => void;
  /** Shows the same rows as a chart of this column. */
  onChartColumn?: (column: number) => void;
}) {
  const kinds = useMemo(
    () => columns.map((_, index) => columnKind(allRows, index, columnTypes?.[index])),
    [columns, allRows, columnTypes],
  );
  const scales = useMemo(() => columns.map((_, index) => decimalScale(columnTypes?.[index])), [columns, columnTypes]);
  const distributions = useMemo(
    () => columns.map((_, index) => columnDistribution(allRows, index, kinds[index])),
    [columns, allRows, kinds],
  );
  const visible = columns.map((_, index) => index).filter((index) => !hiddenColumns?.has(index));
  // Frame 02: whole numbers get 110 px and decimals 104, or 130 / 150 px
  // when their longest shown value needs it; dates 116 and booleans 90. Text
  // columns share the rest, and a header longer than its column truncates.
  // Frame 03: numbers of five characters or fewer fit their header instead.
  const fixedWidths = useMemo(
    () =>
      columns.map((_, index) => {
        if (kinds[index] === "date") return 116;
        if (kinds[index] === "boolean") return 90;
        if (kinds[index] !== "number") return undefined;
        let longest = 0;
        let whole = /INT/i.test(columnTypes?.[index] ?? "") || scales[index] === 0;
        const typed = Boolean(columnTypes?.[index]);
        for (const row of allRows.slice(0, 500)) {
          const cell = row[index];
          if (cell === null || cell === undefined) continue;
          longest = Math.max(longest, withFormat(formatNumber(cell, scales[index]), formats?.[columns[index]]).length);
          if (!typed && !Number.isInteger(Number(cell))) whole = false;
        }
        if (!typed && longest === 0) whole = false;
        // Frame 02s: ORDERS 84, CUSTOMERS 92, AVG_ORDER and MARGIN_PCT 92, REVENUE 112.
        if (narrow) return whole ? (longest <= 6 ? 84 : 92) : longest <= 9 ? 92 : longest <= 13 ? 112 : 130;
        if (longest > 0 && longest <= 5) return headerFitWidth(columns[index]);
        if (longest <= 9) return whole ? 110 : 104;
        return longest <= 13 ? 130 : 150;
      }),
    [columns, allRows, kinds, scales, columnTypes, narrow, formats],
  );
  // With no text column to take the spare width, the last shown column does,
  // so the row-number column keeps its 40 px (02y: one LATE_ORDERS column).
  const lastShown = visible[visible.length - 1];
  const widths = visible.every((index) => fixedWidths[index] !== undefined)
    ? fixedWidths.map((width, index) => (index === lastShown ? undefined : width))
    : fixedWidths;

  return (
    <table
      className="w-full table-fixed border-separate border-spacing-0"
      style={{
        minWidth: Math.max(
          minWidth ?? 0,
          40 + visible.reduce((sum, index) => sum + (widths[index] ?? 160), 0),
        ),
      }}
    >
      <colgroup>
        <col className="w-10" />
        {visible.map((index) => (
          <col
            key={index}
            style={widths[index] === undefined ? undefined : { width: widths[index] }}
          />
        ))}
      </colgroup>
      <thead className="sticky top-0 z-10 bg-subtle">
        <tr className="h-[30px]">
          <th scope="col" className={cn(cellBox, "text-right font-normal", !distribution && "border-b border-border")}>
            <ChartColumn aria-label="Row" className="ml-auto size-3 text-muted-foreground" />
          </th>
          {visible.map((index) => (
            <HeaderCell
              key={`${columns[index]}-${index}`}
              column={columns[index]}
              type={columnTypes?.[index]}
              kind={kinds[index]}
              sorted={sortColumn === index ? sortDirection : null}
              bordered={!distribution}
              onSort={(direction) => onSort(index, direction)}
              onCopyColumn={() =>
                copy(allRows.map((row) => (row[index] === null ? "NULL" : String(row[index]))).join("\n"))
              }
              onHide={onHideColumn ? () => onHideColumn(index) : undefined}
              onFilter={onFilterColumn ? (anchor) => onFilterColumn(index, anchor) : undefined}
              onChart={onChartColumn ? () => onChartColumn(index) : undefined}
              format={formats?.[columns[index]]}
              onFormat={onFormatColumn && kinds[index] === "number" ? (format) => onFormatColumn(columns[index], format) : undefined}
            />
          ))}
        </tr>
        {distribution ? (
        <tr className="h-10 [&>td]:h-10 [&>td]:max-h-10">
          <td className={cn(cellBox, "border-b border-border")} />
          {visible.map((index) => {
            const distribution = distributions[index];
            const peak = distribution.bins ? Math.max(...distribution.bins, 1) : 1;
            return (
              <td key={index} className={cn(cellBox, "border-b border-border pt-[5px] pb-0 align-top")}>
                <div aria-hidden className="flex h-[18px] items-end gap-0.5">
                  {distribution.bins?.map((count, bin) => (
                    <span
                      key={bin}
                      className="min-w-0 flex-1 rounded-[1px] bg-lake/[0.32]"
                      style={{ height: Math.max(2, (count / peak) * 18) }}
                    />
                  ))}
                </div>
                <div className="mt-[3px] truncate type-caption text-muted-foreground tabular-nums">
                  {distribution.shortNote && fixedWidths[index] !== undefined &&
                  captionWidth(distribution.note) > fixedWidths[index] - 17
                    ? distribution.shortNote
                    : distribution.note}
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
            {visible.map((cellIndex) => {
              const cell = row[cellIndex];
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
                  {cell === null || cell === undefined
                    ? "NULL"
                    : kind === "number"
                      ? withFormat(formatNumber(cell, scales[cellIndex]), formats?.[columns[cellIndex]])
                      : String(cell)}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
});

/**
 * A column header with its ⋯ menu (frame 02q). The menu opens under the whole
 * header cell, which keeps the lake focus ring while it is open (RULES 9a).
 */
function HeaderCell({
  column,
  type,
  kind,
  sorted,
  bordered,
  onSort,
  onCopyColumn,
  onHide,
  onFilter,
  onChart,
  format,
  onFormat,
}: {
  format?: ColumnFormat;
  /** A number column's Format submenu; absent for other columns. */
  onFormat?: (format: ColumnFormat) => void;
  column: string;
  type?: string;
  kind: ColumnKind;
  sorted: "asc" | "desc" | null;
  bordered: boolean;
  onSort: (direction?: "asc" | "desc") => void;
  onCopyColumn: () => void;
  onHide?: () => void;
  onFilter?: (anchor: HTMLElement) => void;
  onChart?: () => void;
}) {
  const cellRef = useRef<HTMLTableCellElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [offsets, setOffsets] = useState({ align: 0, side: 6 });
  const label = type || (kind === "number" ? "Number" : kind === "date" ? "Date" : kind === "boolean" ? "Boolean" : "Text");
  return (
    <th
      ref={cellRef}
      scope="col"
      title={type}
      aria-sort={sorted ? (sorted === "asc" ? "ascending" : "descending") : undefined}
      className={cn(cellBox, "relative font-normal", bordered && "border-b border-border")}
    >
      {open ? (
        <span aria-hidden className="pointer-events-none absolute inset-x-1 inset-y-[3px] rounded-xs ring-2 ring-lake" />
      ) : null}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          title={`Sort by ${column}`}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => onSort()}
        >
          <KindGlyph kind={kind} />
          <span className="truncate type-caption text-ink-secondary">{column}</span>
          {type ? <span className="sr-only">({type})</span> : null}
          {/* While the column menu is open its checked sort item shows the order (frame 02q). */}
          {sorted && !open ? (
            sorted === "asc" ? (
              <ArrowUp aria-hidden className="size-3 shrink-0 text-lake" />
            ) : (
              <ArrowDown aria-hidden className="size-3 shrink-0 text-lake" />
            )
          ) : null}
        </button>
        <DropdownMenu
          open={open}
          onOpenChange={(next) => {
            if (next && cellRef.current && buttonRef.current) {
              const cell = cellRef.current.getBoundingClientRect();
              const button = buttonRef.current.getBoundingClientRect();
              setOffsets({
                align: Math.round(cell.left + 4 - button.left),
                side: Math.round(cell.top + 30 - button.bottom),
              });
            }
            setOpen(next);
          }}
        >
          {/* 02q rings the whole header cell, not the ⋯ that opened the menu. */}
          <DropdownMenuTrigger asChild className="data-[state=open]:outline-none">
            <button
              ref={buttonRef}
              type="button"
              aria-label={`Options for ${column}`}
              // The kit draws a 12 px ⋯ (header chrome 47 px): the 16 px hit box overhangs by 2 px a side.
              className="-mx-0.5 flex size-4 shrink-0 items-center justify-center rounded-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Ellipsis className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            alignOffset={offsets.align}
            sideOffset={offsets.side}
            className="w-[220px]"
          >
            <DropdownMenuLabel className="truncate">
              {column} · {label}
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
            {onFilter || onChart ? <DropdownMenuSeparator /> : null}
            {onFilter ? (
              <DropdownMenuItem onSelect={() => cellRef.current && onFilter(cellRef.current)}>
                <Funnel className="size-3.5" />
                Filter values…
              </DropdownMenuItem>
            ) : null}
            {onChart ? (
              <DropdownMenuItem onSelect={onChart}>
                <ChartColumn className="size-3.5" />
                Chart this column
              </DropdownMenuItem>
            ) : null}
            {onFormat ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <DollarSign className="size-3.5" />
                  Format
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-[200px]">
                  <DropdownMenuRadioGroup
                    value={format?.kind === "currency" ? format.currency : (format?.kind ?? "number")}
                    onValueChange={(value) =>
                      onFormat(
                        value === "number" || value === "percent"
                          ? { kind: value }
                          : { kind: "currency", currency: value },
                      )
                    }
                  >
                    <DropdownMenuRadioItem value="number">Number</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="percent">Percent</DropdownMenuRadioItem>
                    <DropdownMenuSeparator />
                    {CURRENCIES.map(([code, name]) => (
                      <DropdownMenuRadioItem key={code} value={code}>
                        {name} ({withFormat("", { kind: "currency", currency: code }) || code})
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onCopyColumn}>
              <Copy className="size-3.5" />
              Copy column
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => copy(column)}>
              <Type className="size-3.5" />
              Copy name
            </DropdownMenuItem>
            {onHide ? (
              <DropdownMenuItem onSelect={onHide}>
                <EyeOff className="size-3.5" />
                Hide column
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </th>
  );
}
