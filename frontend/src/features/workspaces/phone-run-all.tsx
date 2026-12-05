import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, ChevronRight, CircleCheck, CircleDashed, CircleX, Download, LoaderCircle, RefreshCw } from "./icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { failureSentence, statementLabel } from "./run-all-text";
import { decimalScale, formatNumber } from "./result-format";
import type { OnFail, RunStep } from "./run-all";
import type { QueryResponse } from "./types";

const PAGE = 50;
const tap =
  "flex size-11 shrink-0 items-center justify-center rounded-[10px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 disabled:hover:bg-transparent";
const tapButton =
  "flex h-11 items-center justify-center gap-2 rounded-[10px] px-4 text-[14px] leading-5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const rowsLabel = (rows: number) => `${rows.toLocaleString()} ${rows === 1 ? "row" : "rows"}`;

function StepIcon({ state, size = 16 }: { state: RunStep["state"]; size?: 16 | 18 }) {
  const base = size === 18 ? "size-[18px] shrink-0" : "size-4 shrink-0";
  if (state === "success") return <CircleCheck aria-hidden className={cn(base, "text-status-success")} />;
  if (state === "error") return <CircleX aria-hidden className={cn(base, "text-status-danger")} />;
  if (state === "running") return <LoaderCircle aria-hidden className={cn(base, "animate-spin text-lake")} />;
  return <CircleDashed aria-hidden className={cn(base, "text-muted-foreground")} />;
}

const display = (value: unknown, type?: string) =>
  value === null || value === undefined
    ? "NULL"
    : typeof value === "number"
      ? formatNumber(value, decimalScale(type))
      : String(value);

/** One record as a touch row: the first column, the middle ones as a caption, the last as the value. */
function RecordRow({ result, row }: { result: QueryResponse; row: unknown[] }) {
  const { columns, column_types: types } = result;
  const value = columns.length > 1 ? display(row[columns.length - 1], types?.[columns.length - 1]) : null;
  const middle = columns.slice(1, -1).map((column, offset) => {
    const at = offset + 1;
    const cell = row[at];
    const text = display(cell, types?.[at]);
    return typeof cell === "number" ? `${text} ${column.toLowerCase().replace(/_/g, " ")}` : text;
  });
  return (
    <li className="flex h-[52px] items-center gap-3 border-b border-divider last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate text-[14px] leading-5 font-medium text-foreground">{display(row[0], types?.[0])}</span>
        {middle.length ? (
          <span className="truncate text-[12px] leading-4 text-muted-foreground tabular-nums">{middle.join(" · ")}</span>
        ) : null}
      </div>
      {value !== null ? (
        <span className="shrink-0 text-[14px] leading-5 font-medium text-foreground tabular-nums">{value}</span>
      ) : null}
    </li>
  );
}

/**
 * Run all on a phone (frame P7): a full screen over the editor with the
 * totals, one chip per query, the selected result as touch rows, and Run all
 * again with the failure choice pinned at the bottom.
 */
export function PhoneRunAllResults({
  title,
  source,
  steps,
  results,
  selected,
  running,
  onFail,
  onFailChange,
  onSelect,
  onBack,
  onRunAgain,
  onDownload,
  errorView,
}: {
  title: string;
  source: string;
  steps: RunStep[];
  results: QueryResponse[];
  /** Index of the selected step; -1 before the first one finished. */
  selected: number;
  running: boolean;
  onFail: OnFail;
  onFailChange: (value: OnFail) => void;
  onSelect: (step: number) => void;
  onBack: () => void;
  onRunAgain: () => void;
  onDownload: (() => void) | null;
  /** The failed query's card, with Fix with Astro, when the selected query failed. */
  errorView: ReactNode;
}) {
  const [shown, setShown] = useState(PAGE);
  const count = (state: RunStep["state"]) => steps.filter((step) => step.state === state).length;
  const finished = results.filter(Boolean);
  const rows = finished.reduce((sum, result) => sum + (result.success ? result.row_count : 0), 0);
  const ms = finished.reduce((sum, result) => sum + result.elapsed_ms, 0);
  const done = steps.map((step, index) => (step.resultIndex !== null ? index : -1)).filter((index) => index >= 0);
  const at = done.indexOf(selected);
  const step = selected >= 0 ? steps[selected] : null;
  const result = step && step.resultIndex !== null ? (results[step.resultIndex] ?? null) : null;
  const firstFailed = steps.findIndex((item) => item.state === "error");
  const failed = firstFailed >= 0 && steps[firstFailed].resultIndex !== null ? results[steps[firstFailed].resultIndex!] : null;
  const label = step && result ? statementLabel(source, step, result.original_sql ?? "") : null;
  const select = (index: number) => {
    setShown(PAGE);
    onSelect(index);
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Run all results"
      className="fixed inset-0 z-50 flex flex-col bg-surface text-foreground"
    >
      <header className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-1 pe-2">
        <button type="button" aria-label="Back to the editor" className={tap} onClick={onBack}>
          <ChevronLeft aria-hidden className="size-[22px] text-foreground rtl:rotate-180" />
        </button>
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <h2 className="truncate text-[16px] leading-[22px] font-medium">{title}</h2>
          <p className="truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
            {running
              ? `Run all · query ${Math.min(steps.length, count("success") + count("error") + 1)} of ${steps.length}`
              : `Run all · ${steps.length} ${steps.length === 1 ? "query" : "queries"} · ${Math.round(ms).toLocaleString()} ms`}
          </p>
        </div>
        {onDownload ? (
          <button type="button" aria-label="Download results" className={tap} onClick={onDownload}>
            <Download aria-hidden className="size-5 text-ink-secondary" />
          </button>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4">
        <div role="status" aria-label="Run all summary" className="flex shrink-0 items-center gap-2 rounded-[10px] bg-subtle p-3 tabular-nums">
          {running ? (
            <>
              <StepIcon state="running" size={18} />
              <span className="text-[14px] leading-5 font-medium">
                {count("success") + count("error")} of {steps.length} done
              </span>
            </>
          ) : (
            <>
              <StepIcon state="success" size={18} />
              <span className="text-[14px] leading-5 font-medium">{count("success")} succeeded</span>
              {count("error") ? (
                <>
                  <StepIcon state="error" size={18} />
                  <span className="text-[14px] leading-5 font-medium text-status-danger">{count("error")} failed</span>
                </>
              ) : null}
              {count("not-run") ? (
                <>
                  <StepIcon state="not-run" size={18} />
                  <span className="text-[14px] leading-5 font-medium">{count("not-run")} not run</span>
                </>
              ) : null}
            </>
          )}
          <span className="flex-1" />
          <span className="text-[12px] leading-4 text-muted-foreground">{rowsLabel(rows)}</span>
        </div>

        <div role="group" aria-label="Results" className="flex h-11 shrink-0 gap-2 overflow-x-auto [scrollbar-width:none]">
          {steps.map((item, index) => {
            const itemResult = item.resultIndex !== null ? (results[item.resultIndex] ?? null) : null;
            const on = index === selected;
            const failedItem = item.state === "error";
            const note = failedItem
              ? "Failed"
              : item.state === "running"
                ? "Running"
                : item.state === "waiting"
                  ? "Waiting"
                  : item.state === "not-run"
                    ? "Not run"
                    : itemResult && !itemResult.columns.length
                      ? `${(itemResult.affected_rows ?? 0).toLocaleString()} affected`
                      : rowsLabel(itemResult?.row_count ?? 0);
            return (
              <button
                key={index}
                type="button"
                aria-label={`Result ${index + 1}, ${note}`}
                aria-pressed={on}
                disabled={item.resultIndex === null}
                onClick={() => select(index)}
                className={cn(
                  "flex h-11 shrink-0 items-center gap-1.5 rounded-[10px] border px-3 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  on ? "border-lake bg-selected" : failedItem ? "border-status-danger bg-surface" : "border-border bg-surface",
                )}
              >
                <StepIcon state={item.state} />
                <span className="text-[14px] leading-5 font-medium">{index + 1}</span>
                <span className={cn("text-[12px] leading-4 tabular-nums", failedItem ? "text-status-danger" : "text-muted-foreground")}>
                  {note}
                </span>
              </button>
            );
          })}
        </div>

        {step ? (
          <div className="flex h-11 shrink-0 items-center gap-1">
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[14px] leading-5 font-medium">
                Results {selected + 1} of {steps.length}
              </span>
              {result ? (
                <span className="truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
                  {[label, result.success && result.columns.length ? rowsLabel(result.row_count) : null, `${Math.round(result.elapsed_ms)} ms`]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              ) : null}
            </div>
            <button type="button" aria-label="Previous result" className={tap} disabled={at <= 0} onClick={() => select(done[at - 1])}>
              <ChevronLeft aria-hidden className="size-5 text-ink-secondary rtl:rotate-180" />
            </button>
            <button
              type="button"
              aria-label="Next result"
              className={tap}
              disabled={at < 0 || at >= done.length - 1}
              onClick={() => select(done[at + 1])}
            >
              <ChevronRight aria-hidden className="size-5 text-ink-secondary rtl:rotate-180" />
            </button>
          </div>
        ) : null}

        {result && !result.success ? (
          <div className="shrink-0">{errorView}</div>
        ) : result && result.columns.length ? (
          <>
            <ul aria-label={`Result ${selected + 1} rows`} className="shrink-0 rounded-xl border border-border px-3">
              {result.rows.slice(0, shown).map((row, index) => (
                <RecordRow key={index} result={result} row={row} />
              ))}
            </ul>
            {result.rows.length > shown ? (
              <button
                type="button"
                className={cn(tapButton, "shrink-0 border border-input bg-surface hover:bg-muted")}
                onClick={() => setShown((current) => current + PAGE)}
              >
                Show {Math.min(PAGE, result.rows.length - shown).toLocaleString()} more of {result.rows.length.toLocaleString()} rows
              </button>
            ) : null}
          </>
        ) : result ? (
          <p className="shrink-0 text-[14px] leading-5 text-ink-secondary">
            {(result.affected_rows ?? 0).toLocaleString()} {result.affected_rows === 1 ? "row" : "rows"} changed.
          </p>
        ) : null}

        {failed && selected !== firstFailed ? (
          <p className="shrink-0 text-[12px] leading-4 text-muted-foreground">
            Query {firstFailed + 1} failed: {failureSentence(failed)}. Tap {firstFailed + 1} for the error and Fix with Astro.
          </p>
        ) : null}
      </div>

      <footer className="flex shrink-0 gap-2 border-t border-border bg-surface px-3 pt-[7px] pb-[max(8px,env(safe-area-inset-bottom))]">
        <button
          type="button"
          disabled={running}
          className={cn(tapButton, "min-w-0 flex-1 bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-60")}
          onClick={onRunAgain}
        >
          <RefreshCw aria-hidden className="size-[18px] shrink-0" />
          Run all again
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger className={cn(tapButton, "shrink-0 border border-input bg-surface hover:bg-muted")}>
            <ChevronDown aria-hidden className="size-[18px] shrink-0" />
            On failure: {onFail === "stop" ? "Stop" : "Continue"}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" sideOffset={6} className="z-[60] w-56">
            <DropdownMenuRadioGroup value={onFail} onValueChange={(value) => onFailChange(value as OnFail)}>
              <DropdownMenuRadioItem value="stop">Stop at the failed query</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="continue">Continue with the rest</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </footer>
    </div>,
    document.body,
  );
}
