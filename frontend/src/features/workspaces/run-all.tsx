import { useSyncExternalStore, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, CircleCheck, CircleDashed, CircleX, Clock, LoaderCircle, Rows3 } from "./icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { QueryResponse } from "./types";

/** One statement of a Run all, in file order (frames 02y, 02z). */
export type RunStep = {
  /** First and last line of the statement in the file. */
  line: number;
  endLine: number;
  state: "waiting" | "running" | "success" | "error" | "not-run";
  /** Index into the run's results once the statement finished. */
  resultIndex: number | null;
  startedAt: number | null;
};

/** What Run all does when a statement fails: stop there, or run the rest. */
export type OnFail = "stop" | "continue";

const ON_FAIL_KEY = "lakespace.workspaces.run-all-on-fail";
const listeners = new Set<() => void>();

function readOnFail(): OnFail {
  try {
    return localStorage.getItem(ON_FAIL_KEY) === "continue" ? "continue" : "stop";
  } catch {
    return "stop";
  }
}

export function setOnFail(value: OnFail) {
  try {
    localStorage.setItem(ON_FAIL_KEY, value);
  } catch {
    // Storage may be refused; the choice then lasts until reload.
  }
  listeners.forEach((listener) => listener());
}

/** The person's choice, kept in this browser; Stop unless they chose Continue. */
export function useOnFail(): OnFail {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readOnFail,
    () => "stop",
  );
}

/** First and last line (1-based) of a statement that starts and ends at these offsets. */
export function statementLines(source: string, start: number, end: number) {
  const first = source.slice(0, start).split("\n").length;
  const lines = source.slice(start, end).split("\n");
  const endLine = first + lines.length - 1;
  // The statement starts at its first line of SQL, after blank lines and
  // "--" comments above it (02y marks line 2 under the file's comment).
  let skip = 0;
  while (skip < lines.length - 1 && (lines[skip].trim() === "" || lines[skip].trim().startsWith("--"))) skip++;
  return { line: first + skip, endLine };
}

function StepIcon({ state, className }: { state: RunStep["state"]; className?: string }) {
  const base = cn("size-3.5 shrink-0", className);
  if (state === "success") return <CircleCheck aria-hidden className={cn(base, "text-status-success")} />;
  if (state === "error") return <CircleX aria-hidden className={cn(base, "text-status-danger")} />;
  if (state === "running") return <LoaderCircle aria-hidden className={cn(base, "animate-spin text-lake")} />;
  return <CircleDashed aria-hidden className={cn(base, "text-muted-foreground")} />;
}

const rowsLabel = (rows: number) => `${rows.toLocaleString()} ${rows === 1 ? "row" : "rows"}`;

/** What a step's chip says after its name. */
function stepNote(step: RunStep, result: QueryResponse | null, now: number): string {
  if (step.state === "running") return `${Math.max(0, Math.round((now - (step.startedAt ?? now)) / 1000))} s`;
  if (step.state === "waiting") return "Waiting";
  if (step.state === "not-run") return "Not run";
  if (!result) return "";
  const ms = `${Math.round(result.elapsed_ms)} ms`;
  if (step.state === "error") return `Failed · ${ms}`;
  if (!result.columns.length) return `${(result.affected_rows ?? 0).toLocaleString()} affected · ${ms}`;
  return `${rowsLabel(result.row_count)} · ${ms}`;
}

/**
 * The statement switcher (frames 02y, 02z): Results N of M with previous and
 * next, then one chip per statement with its state, rows and time.
 */
export function RunAllStrip({
  steps,
  results,
  selected,
  now,
  onSelect,
}: {
  steps: RunStep[];
  results: QueryResponse[];
  /** Index of the selected step. */
  selected: number;
  now: number;
  onSelect: (step: number) => void;
}) {
  const finished = steps.map((step, index) => (step.resultIndex !== null ? index : -1)).filter((index) => index >= 0);
  const at = finished.indexOf(selected);
  return (
    // ws_astro runAllResults: 40 px on the subtle fill, 6 px apart, 10 px sides.
    <div className="flex h-10 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border bg-subtle px-2.5">
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Previous result"
        disabled={at <= 0}
        onClick={() => onSelect(finished[at - 1])}
      >
        <ChevronLeft />
      </Button>
      <span className="shrink-0 type-caption-medium text-foreground tabular-nums">
        Results {selected + 1} of {steps.length}
      </span>
      <Button
        size="icon-sm"
        variant="ghost"
        aria-label="Next result"
        disabled={at < 0 || at >= finished.length - 1}
        onClick={() => onSelect(finished[at + 1])}
      >
        <ChevronRight />
      </Button>
      <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />
      {steps.map((step, index) => {
        const result = step.resultIndex !== null ? (results[step.resultIndex] ?? null) : null;
        const on = index === selected;
        return (
          <button
            key={index}
            type="button"
            aria-pressed={on}
            disabled={step.resultIndex === null}
            onClick={() => onSelect(index)}
            className={cn(
              "flex h-7 shrink-0 items-center gap-1.5 rounded-[7px] pr-[9px] pl-[7px] type-caption outline-none focus-visible:ring-2 focus-visible:ring-ring",
              on
                ? cn("bg-surface ring-[1.5px] ring-inset", step.state === "error" ? "ring-status-danger" : "ring-lake")
                : "hover:bg-muted disabled:hover:bg-transparent",
            )}
          >
            <StepIcon state={step.state} />
            <span
              className={cn(
                on ? "type-caption-medium" : "type-caption",
                step.state === "waiting" || step.state === "not-run" ? "text-muted-foreground" : "text-foreground",
              )}
            >
              Result {index + 1}
            </span>
            <span
              className={cn(
                "tabular-nums",
                step.state === "error" ? "text-status-danger" : "text-muted-foreground",
              )}
            >
              {stepNote(step, result, now)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Lines of the statement above its rows: "Lines 10–12", then rows and time. */
export function StepCaption({ step, result }: { step: RunStep; result: QueryResponse }) {
  return (
    <div className="flex h-[34px] shrink-0 items-center gap-1.5 pr-2.5 pl-3 type-caption text-muted-foreground tabular-nums">
      <span>{step.line === step.endLine ? `Line ${step.line}` : `Lines ${step.line}–${step.endLine}`}</span>
      <span className="flex-1" />
      {result.columns.length ? <span className="text-ink-secondary">{rowsLabel(result.row_count)}</span> : null}
      <span aria-hidden>·</span>
      <span className="text-ink-secondary">{Math.round(result.elapsed_ms)} ms</span>
    </div>
  );
}

/**
 * The run's totals under the results (frames 02y, 02z), and the choice of
 * what happens when a statement fails.
 */
export function RunAllSummary({
  steps,
  results,
  onFail,
  onFailChange,
}: {
  steps: RunStep[];
  results: QueryResponse[];
  onFail: OnFail;
  onFailChange: (value: OnFail) => void;
}) {
  const count = (state: RunStep["state"]) => steps.filter((step) => step.state === state).length;
  const running = steps.some((step) => step.state === "running");
  const rows = results.reduce((sum, result) => sum + (result.success ? result.row_count : 0), 0);
  const ms = results.reduce((sum, result) => sum + result.elapsed_ms, 0);
  const item = (icon: ReactNode, text: string) => (
    <span className="flex items-center gap-1.5">
      {icon}
      {text}
    </span>
  );
  return (
    <div
      role="status"
      aria-label="Run all summary"
      className="flex h-9 shrink-0 items-center gap-4 border-t border-border px-3 type-caption text-ink-secondary tabular-nums"
    >
      {running ? (
        <>
          {item(<StepIcon state="success" />, `${count("success") + count("error")} done`)}
          {item(<StepIcon state="running" />, "1 running")}
          {count("waiting") ? item(<StepIcon state="waiting" />, `${count("waiting")} waiting`) : null}
        </>
      ) : (
        <>
          {item(<StepIcon state="success" />, `${count("success")} succeeded`)}
          {count("error") ? item(<StepIcon state="error" />, `${count("error")} failed`) : null}
          {count("not-run") ? item(<StepIcon state="not-run" />, `${count("not-run")} not run`) : null}
          {item(<Rows3 aria-hidden className="size-3.5 text-muted-foreground" />, rowsLabel(rows))}
          {item(<Clock aria-hidden className="size-3.5 text-muted-foreground" />, `${Math.round(ms).toLocaleString()} ms`)}
        </>
      )}
      <span className="flex-1" />
      <span className="text-muted-foreground">If a query fails</span>
      <div
        role="radiogroup"
        aria-label="If a query fails"
        className="flex h-[26px] items-center gap-0.5 rounded-[7px] bg-muted p-0.5"
      >
        {(["stop", "continue"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={onFail === value}
            onClick={() => onFailChange(value)}
            className={cn(
              "flex h-[22px] items-center rounded-sm px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
              onFail === value
                ? "bg-surface type-caption-medium text-foreground shadow-[0_1px_2px_rgb(24_24_27/0.08)]"
                : "type-caption text-ink-secondary hover:text-foreground",
            )}
          >
            {value === "stop" ? "Stop" : "Continue"}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Why the statements after a failed one ran, or did not. */
export function failedStepContext(steps: RunStep[], index: number, onFail: OnFail): string {
  const step = steps[index];
  const after = steps.slice(index + 1);
  const where = `Query ${index + 1} of ${steps.length} · line ${step.line}.`;
  if (!after.length) return where;
  const names = after.map((_, offset) => index + 2 + offset);
  const list = names.length === 1 ? `Query ${names[0]}` : `Queries ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const ran = after.some((item) => item.state === "success" || item.state === "error");
  if (ran && onFail === "continue")
    return `${where} ${list} ran because "If a query fails" is set to Continue.`;
  return `${where} ${list} did not run because "If a query fails" is set to Stop.`;
}

/** Gutter marks per statement (frames 02y, 02z): Monaco line-number classes. */
export const STEP_MARK_STYLES = `
  .lakespace-step::before { content: ""; position: absolute; left: 2px; top: 50%; width: 12px; height: 12px; margin-top: -6px;
    -webkit-mask: var(--lakespace-step-icon) center / contain no-repeat; mask: var(--lakespace-step-icon) center / contain no-repeat; }
  .lakespace-step-success::before { background: var(--status-success); --lakespace-step-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='m9 12 2 2 4-4'/%3E%3C/svg%3E"); }
  .lakespace-step-error::before { background: var(--status-danger); --lakespace-step-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3Cpath d='m15 9-6 6M9 9l6 6'/%3E%3C/svg%3E"); }
  .lakespace-step-running::before { background: var(--accent-lake); animation: lakespace-step-spin 1s linear infinite; --lakespace-step-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round'%3E%3Cpath d='M21 12a9 9 0 1 1-6.2-8.6'/%3E%3C/svg%3E"); }
  .lakespace-step-waiting::before, .lakespace-step-not-run::before { background: var(--muted-foreground); --lakespace-step-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-dasharray='3 3'%3E%3Ccircle cx='12' cy='12' r='10'/%3E%3C/svg%3E"); }
  @keyframes lakespace-step-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .lakespace-step-running::before { animation: none; } }
`;
