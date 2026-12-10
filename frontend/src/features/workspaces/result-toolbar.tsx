import { useMemo, useState } from "react";
import { Columns3, Plus, Search, X } from "./icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { QueryResponse } from "./types";

type Cell = string | number | boolean | null;

/** What the person narrowed the returned rows to: the same rows, never a new query. */
export type ResultView = {
  search: string;
  hidden: ReadonlySet<number>;
  /** Column index → the values kept. */
  filters: ReadonlyMap<number, ReadonlySet<string>>;
};

export const EMPTY_VIEW: ResultView = { search: "", hidden: new Set(), filters: new Map() };

const cellText = (cell: Cell) => (cell === null ? "NULL" : String(cell));

/** The rows a view keeps, in their returned order. */
export function viewRows(rows: Cell[][], view: ResultView): Cell[][] {
  const needle = view.search.trim().toLowerCase();
  if (!needle && view.filters.size === 0) return rows;
  return rows.filter((row) => {
    for (const [column, kept] of view.filters) if (!kept.has(cellText(row[column] ?? null))) return false;
    return !needle || row.some((cell) => cellText(cell).toLowerCase().includes(needle));
  });
}

/** The result with only the rows the view keeps; columns and timings unchanged. */
export function applyView(result: QueryResponse | null, view: ResultView): QueryResponse | null {
  if (!result || !result.columns.length) return result;
  const rows = viewRows(result.rows, view);
  return rows === result.rows ? result : { ...result, rows, row_count: rows.length };
}

/**
 * Compile and execute (RULES 10): a 44×4 bar after the time. Compile is LakeSpace's
 * own work (parse, bind, policy); execute is the engine round trip; the rest of
 * the track is reading rows. Absent when the run did not report the split.
 */
export function TimeSplit({ result }: { result: QueryResponse | null }) {
  const split = timeSplit(result);
  if (!split) return null;
  const width = (ms: number) => `${Math.max(0, Math.min(100, (ms / split.total) * 100))}%`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={`Compile ${split.compile} ms, execute ${split.execute} ms`}
          className="flex h-1 w-11 shrink-0 overflow-hidden rounded-xs bg-muted"
        >
          <span className="h-full bg-chart-4" style={{ width: width(split.compile) }} />
          <span className="h-full bg-lake" style={{ width: width(split.execute) }} />
        </span>
      </TooltipTrigger>
      <TooltipContent>
        Compile {split.compile} ms · Execute {split.execute} ms
        {split.fetch ? ` · Read rows ${split.fetch} ms` : ""}
      </TooltipContent>
    </Tooltip>
  );
}

export function timeSplit(result: QueryResponse | null) {
  if (!result || result.lakespace_ms == null || result.engine_roundtrip_ms == null) return null;
  const fetch = Math.max(0, Math.round(result.fetch_ms ?? 0));
  const compile = Math.max(0, Math.round(result.lakespace_ms));
  // Time spent waiting for a place in the workload pool, when the engine reports it.
  const queue = result.queue_ms != null ? Math.max(0, Math.round(result.queue_ms)) : null;
  const execute = Math.max(0, Math.round(result.engine_roundtrip_ms) - fetch - (queue ?? 0));
  const total = Math.max(1, compile + (queue ?? 0) + execute + fetch);
  return { compile, queue, execute, fetch, total };
}

/** Search the returned rows: an icon that opens a small field in the toolbar. */
export function ResultSearch({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(Boolean(value));
  if (!open)
    return (
      <Button size="icon-sm" variant="ghost" aria-label="Search results" title="Search results" onClick={() => setOpen(true)}>
        <Search />
      </Button>
    );
  return (
    <label className="flex h-[26px] w-44 items-center gap-1.5 rounded-lg border border-input bg-surface px-2">
      <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <input
        autoFocus
        aria-label="Search results"
        placeholder="Search rows"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            onChange("");
            setOpen(false);
          }
        }}
        className="min-w-0 flex-1 bg-transparent type-caption text-foreground outline-none placeholder:text-muted-foreground"
      />
      <button
        type="button"
        aria-label="Close search"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => {
          onChange("");
          setOpen(false);
        }}
      >
        <X className="size-3" />
      </button>
    </label>
  );
}

/** Show or hide result columns. */
export function ColumnsMenu({
  columns,
  hidden,
  onChange,
}: {
  columns: string[];
  hidden: ReadonlySet<number>;
  onChange: (hidden: ReadonlySet<number>) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" aria-label="Columns" title="Columns">
          <Columns3 />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} className="max-h-80 w-56 overflow-y-auto">
        <DropdownMenuLabel>Columns</DropdownMenuLabel>
        {columns.map((column, index) => (
          <DropdownMenuCheckboxItem
            key={`${column}-${index}`}
            checked={!hidden.has(index)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => {
              const next = new Set(hidden);
              if (checked) next.delete(index);
              else if (next.size < columns.length - 1) next.add(index);
              onChange(next);
            }}
          >
            <span className="truncate type-mono">{column}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Applied filters as chips (column · values, with ×), then a dashed Add filter chip. */
const quarterOf = (value: string) => {
  const match = /^(\d{4})-(\d{2})-\d{2}/.exec(value);
  return match ? `Q${Math.ceil(Number(match[2]) / 3)} ${match[1]}` : null;
};

/**
 * A date filter's chip label (02h "Q3 2026"): the quarter, when the kept values
 * are every returned value of one calendar quarter. Null otherwise.
 */
export function dateFilterLabel(kept: ReadonlySet<string>, values: ReadonlySet<string>): string | null {
  if (kept.size < 2) return null;
  const quarters = new Set([...kept].map(quarterOf));
  if (quarters.size !== 1) return null;
  const [quarter] = quarters;
  if (!quarter) return null;
  for (const value of values) if (quarterOf(value) === quarter && !kept.has(value)) return null;
  return quarter;
}

export function FilterChips({
  result,
  view,
  onRemove,
  onAdd,
}: {
  result: QueryResponse;
  view: ResultView;
  onRemove: (column: number) => void;
  onAdd?: (anchor: HTMLElement) => void;
}) {
  const distinct = useMemo(
    () => new Map([...view.filters.keys()].map((column) => [column, new Set(result.rows.map((row) => cellText(row[column] ?? null)))])),
    [result.rows, view.filters],
  );
  return (
    <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
      {[...view.filters].map(([column, kept]) => (
        <span
          key={column}
          className="flex h-[22px] shrink-0 items-center gap-1.5 rounded-sm border border-border bg-surface pr-1 pl-2 type-caption"
        >
          <span className="type-mono text-ink-secondary">{result.columns[column]}</span>
          <span className="text-foreground tabular-nums">
            {kept.size === 1
              ? [...kept][0]
              : (dateFilterLabel(kept, distinct.get(column) ?? kept) ??
                `${kept.size} of ${distinct.get(column)?.size ?? kept.size}`)}
          </span>
          <button
            type="button"
            aria-label={`Remove the ${result.columns[column]} filter`}
            className="flex size-4 items-center justify-center rounded-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            onClick={() => onRemove(column)}
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {onAdd ? (
        <button
          type="button"
          className="flex h-[22px] shrink-0 items-center gap-1 rounded-sm border border-dashed border-input px-2 type-caption text-ink-secondary hover:text-foreground"
          onClick={(event) => onAdd(event.currentTarget)}
        >
          <Plus className="size-3" />
          Add filter
        </button>
      ) : null}
    </div>
  );
}

/**
 * Filter values (RULES 9a): search, checkbox rows with counts, Clear and Apply.
 * Opens under the element that asked for it; without a column it first lists columns.
 */
export function FilterValuesPopover({
  result,
  request,
  view,
  onApply,
  onClose,
}: {
  result: QueryResponse;
  request: { column: number | null; anchor: HTMLElement } | null;
  view: ResultView;
  onApply: (column: number, kept: ReadonlySet<string> | null) => void;
  onClose: () => void;
}) {
  return (
    <Popover open={Boolean(request)} onOpenChange={(open) => !open && onClose()}>
      {request ? <PopoverAnchor virtualRef={{ current: request.anchor }} /> : null}
      <PopoverContent align="start" sideOffset={4} className="w-[260px] p-0">
        {request ? (
          <FilterBody
            key={request.column ?? -1}
            result={result}
            initialColumn={request.column}
            view={view}
            onApply={(column, kept) => {
              onApply(column, kept);
              onClose();
            }}
          />
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function FilterBody({
  result,
  initialColumn,
  view,
  onApply,
}: {
  result: QueryResponse;
  initialColumn: number | null;
  view: ResultView;
  onApply: (column: number, kept: ReadonlySet<string> | null) => void;
}) {
  const [column, setColumn] = useState(initialColumn);
  const [query, setQuery] = useState("");
  const counts = useMemo(() => {
    if (column === null) return [];
    const tally = new Map<string, number>();
    for (const row of result.rows) {
      const key = cellText(row[column] ?? null);
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    return [...tally].sort((a, b) => b[1] - a[1]);
  }, [result.rows, column]);
  const [kept, setKept] = useState<Set<string>>(() =>
    new Set(column !== null ? (view.filters.get(column) ?? []) : []),
  );
  if (column === null)
    return (
      <div className="flex flex-col p-1">
        <div className="flex h-7 items-center px-2 type-caption text-muted-foreground">Filter by</div>
        {result.columns.map((name, index) => (
          <button
            key={`${name}-${index}`}
            type="button"
            className="flex h-7 items-center rounded-sm px-2 text-left type-mono text-foreground hover:bg-muted"
            onClick={() => {
              setColumn(index);
              setKept(new Set(view.filters.get(index) ?? []));
            }}
          >
            {name}
          </button>
        ))}
      </div>
    );
  const shown = counts.filter(([value]) => value.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div className="flex flex-col">
      <label className="flex h-[30px] items-center gap-2 border-b border-border px-3">
        <Search aria-hidden className="size-3.5 text-muted-foreground" />
        <input
          autoFocus
          aria-label={`Search ${result.columns[column]} values`}
          placeholder={`Search ${result.columns[column]}`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="min-w-0 flex-1 bg-transparent type-body outline-none placeholder:text-muted-foreground"
        />
      </label>
      <div className="max-h-56 overflow-y-auto p-1">
        {shown.map(([value, count]) => (
          <label key={value} className="flex h-7 cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-muted">
            <Checkbox
              checked={kept.has(value)}
              onCheckedChange={(checked) =>
                setKept((current) => {
                  const next = new Set(current);
                  if (checked) next.add(value);
                  else next.delete(value);
                  return next;
                })
              }
            />
            <span className={cn("min-w-0 flex-1 truncate type-body", value === "NULL" ? "text-disabled" : "text-foreground")}>
              {value}
            </span>
            <span className="type-caption text-muted-foreground tabular-nums">{count}</span>
          </label>
        ))}
      </div>
      <div className="flex h-10 items-center justify-end gap-1.5 border-t border-border bg-subtle px-2">
        <Button size="sm" variant="ghost" onClick={() => onApply(column, null)}>
          Clear
        </Button>
        <Button size="sm" disabled={kept.size === 0} onClick={() => onApply(column, kept)}>
          Apply
        </Button>
      </div>
    </div>
  );
}
