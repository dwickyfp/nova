import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import type { LucideIcon } from "lucide-react";
import { designIcon } from "@/components/ui/design-icons";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ChevronLeft, ChevronRight, Copy, Ellipsis, Hash, ListChecks, Pencil, Play, WandSparkles } from "./icons";
import { displayValue, formatHistoryTime } from "./result-format";
import type { QueryResponse } from "./types";

const Sparkles = designIcon("sparkles");
const Hand = designIcon("hand");

/** What a long-press on the code can do with the selected lines (frame P6). */
export type LineAction = "ask" | "run" | "copy" | "comment" | "format";
export type LineRange = [start: number, end: number];

const tap =
  "flex size-11 shrink-0 items-center justify-center rounded-[10px] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:text-disabled disabled:hover:bg-transparent";
const tapButton =
  "flex h-11 items-center justify-center gap-2 rounded-[10px] px-4 text-[14px] leading-5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const HOLD_MS = 450;
const KEYWORDS = new Set(
  "SELECT FROM JOIN LEFT RIGHT INNER OUTER FULL CROSS ON WHERE AND OR NOT IN IS NULL GROUP BY ORDER HAVING AS DESC ASC SUM COUNT AVG MIN MAX INSERT INTO VALUES UPDATE SET DELETE LIMIT OFFSET WITH UNION ALL DISTINCT CASE WHEN THEN ELSE END BETWEEN LIKE CREATE TABLE VIEW DROP ALTER".split(" "),
);

/** One line of SQL in the kit's code colours: comments, strings, keywords and numbers. */
function CodeText({ text }: { text: string }) {
  if (text.trim().startsWith("--")) return <span className="text-[var(--code-comment)]">{text}</span>;
  const parts: { text: string; tone?: string }[] = [];
  const pattern = /('[^']*'?)|(--.*$)|\b([A-Za-z_]+)\b|\b(\d+(?:\.\d+)?)\b/g;
  let last = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index) });
    const tone = match[1]
      ? "text-[var(--code-string)]"
      : match[2]
        ? "text-[var(--code-comment)]"
        : match[3]
          ? KEYWORDS.has(match[3].toUpperCase()) ? "text-[var(--code-keyword)]" : undefined
          : "text-[var(--code-number)]";
    parts.push({ text: match[0], tone });
    last = pattern.lastIndex;
  }
  if (last < text.length) parts.push({ text: text.slice(last) });
  return (
    <>
      {parts.map((part, index) =>
        part.tone ? (
          <span key={index} className={part.tone}>
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

const rowsLabel = (rows: number) => `${rows.toLocaleString()} ${rows === 1 ? "row" : "rows"}`;

/** "6 rows · 184 ms · 2 min ago" under Results. */
function resultCaption(result: QueryResponse, ranAt: number | null) {
  const when = ranAt ? formatHistoryTime(new Date(ranAt).toISOString()).replace(/^Just now$/, "just now") : null;
  const size = result.columns.length ? rowsLabel(result.row_count) : `${(result.affected_rows ?? 0).toLocaleString()} changed`;
  return [size, `${Math.round(result.elapsed_ms).toLocaleString()} ms`, when].filter(Boolean).join(" · ");
}

function ResultCards({ result }: { result: QueryResponse }) {
  const [index, setIndex] = useState(0);
  const total = result.rows.length;
  const at = Math.min(index, Math.max(0, total - 1));
  const row = result.rows[at] ?? [];
  useEffect(() => setIndex(0), [result]);
  return (
    <section aria-label="Result rows" className="flex shrink-0 flex-col rounded-xl border border-border px-3.5 pb-2">
      <div className="flex h-11 items-center">
        <span className="min-w-0 flex-1 text-[12px] leading-4 font-medium text-muted-foreground tabular-nums">
          Row {(at + 1).toLocaleString()} of {total.toLocaleString()}
        </span>
        <button type="button" aria-label="Previous row" className={cn(tap, "text-ink-secondary")} disabled={at <= 0} onClick={() => setIndex(at - 1)}>
          <ChevronLeft aria-hidden className="size-5 rtl:rotate-180" />
        </button>
        <button type="button" aria-label="Next row" className={cn(tap, "text-ink-secondary")} disabled={at >= total - 1} onClick={() => setIndex(at + 1)}>
          <ChevronRight aria-hidden className="size-5 rtl:rotate-180" />
        </button>
      </div>
      <dl className="flex flex-col">
        {result.columns.map((column, column_index) => (
          <div key={column} className="flex min-h-9 items-center gap-3 border-b border-divider last:border-b-0">
            <dt className="min-w-0 flex-1 truncate type-mono text-muted-foreground">{column}</dt>
            <dd className="min-w-0 truncate text-[14px] leading-5 font-medium text-foreground tabular-nums">
              {displayValue(row[column_index], result.column_types?.[column_index])}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ResultTable({ result }: { result: QueryResponse }) {
  return (
    <div className="shrink-0 overflow-x-auto rounded-xl border border-border">
      <table aria-label="Result rows" className="min-w-full border-collapse text-[14px] leading-5 tabular-nums">
        <thead>
          <tr className="border-b border-border bg-subtle">
            {result.columns.map((column) => (
              <th key={column} scope="col" className="h-9 px-3 text-start type-mono font-normal whitespace-nowrap text-muted-foreground">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, index) => (
            <tr key={index} className="border-b border-divider last:border-b-0">
              {result.columns.map((column, column_index) => (
                <td
                  key={column}
                  className={cn("h-11 px-3 whitespace-nowrap", typeof row[column_index] === "number" ? "text-end" : "text-start")}
                >
                  {displayValue(row[column_index], result.column_types?.[column_index])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const MENU: { action: LineAction; label: string; icon: LucideIcon; writes?: boolean }[] = [
  { action: "ask", label: "Ask Astro", icon: Sparkles },
  { action: "run", label: "Run selection", icon: Play },
  { action: "copy", label: "Copy", icon: Copy },
  { action: "comment", label: "Comment out", icon: Hash, writes: true },
  { action: "format", label: "Format selection", icon: WandSparkles, writes: true },
];

/**
 * Frames P5 and P6: on a phone a SQL file opens to read and run. The code
 * wraps instead of scrolling sideways, the last result comes as one card per
 * row (or a table), and Run, Run all and More are pinned at the bottom.
 * A long-press on the code (or a right-click) selects lines, a drag extends
 * them, and the menu acts on them through the page's own editor actions.
 * Edit opens the full editor.
 */
export function PhoneSqlFile({
  title,
  subtitle,
  source,
  result,
  ranAt,
  running,
  readOnly,
  errorView,
  onBack,
  onEdit,
  onRun,
  onRunAll,
  onLines,
  more,
}: {
  title: string;
  subtitle: string;
  source: string;
  /** The result the editor shows now, or null before the first run. */
  result: QueryResponse | null;
  ranAt: number | null;
  running: boolean;
  readOnly: boolean;
  /** The failed query's card, with Fix with Astro, when the last run failed. */
  errorView: React.ReactNode;
  onBack: () => void;
  onEdit: () => void;
  onRun: () => void;
  onRunAll: () => void;
  onLines: (action: LineAction, range: LineRange) => void;
  more: { label: string; onSelect: () => void; disabled?: boolean }[];
}) {
  const lines = source.split("\n");
  const [view, setView] = useState<"cards" | "table">("cards");
  const [range, setRange] = useState<LineRange | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const hold = useRef<{ timer: number; x: number; y: number; anchor: number; held: boolean } | null>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const [marks, setMarks] = useState<{ start: { x: number; y: number }; end: { x: number; y: number }; menuTop: number } | null>(null);

  const lineAt = (x: number, y: number) => {
    const element = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-line]");
    return element ? Number(element.dataset.line) : null;
  };
  const select = (anchor: number, to: number) => setRange(anchor <= to ? [anchor, to] : [to, anchor]);
  const clear = () => {
    setMenuOpen(false);
    setRange(null);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const anchor = lineAt(event.clientX, event.clientY);
    if (anchor === null) return;
    const state = { timer: 0, x: event.clientX, y: event.clientY, anchor, held: false };
    state.timer = window.setTimeout(() => {
      state.held = true;
      setMenuOpen(false);
      select(anchor, anchor);
      navigator.vibrate?.(10);
    }, HOLD_MS);
    hold.current = state;
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = hold.current;
    if (!state) return;
    if (!state.held) {
      // Moving before the hold ends is a scroll, not a selection.
      if (Math.hypot(event.clientX - state.x, event.clientY - state.y) > 8) {
        window.clearTimeout(state.timer);
        hold.current = null;
      }
      return;
    }
    event.preventDefault();
    const to = lineAt(event.clientX, event.clientY);
    if (to !== null) select(state.anchor, to);
  };
  const onPointerUp = () => {
    const state = hold.current;
    hold.current = null;
    if (!state) return;
    window.clearTimeout(state.timer);
    if (state.held) setMenuOpen(true);
  };

  // The handles sit at the start of the first selected line and the end of
  // the last; the menu opens under the selection, inside the screen.
  useLayoutEffect(() => {
    const code = codeRef.current;
    if (!range || !code) {
      setMarks(null);
      return;
    }
    const first = code.querySelector<HTMLElement>(`[data-line="${range[0]}"] [data-text]`);
    const last = code.querySelector<HTMLElement>(`[data-line="${range[1]}"] [data-text]`);
    if (!first || !last) return;
    const a = first.getBoundingClientRect();
    // The text's own end, not the line box: a Range measures the glyphs.
    const text = document.createRange();
    text.selectNodeContents(last);
    const rects = text.getClientRects();
    const end = rects[rects.length - 1]?.right ?? last.getBoundingClientRect().left;
    const bottom = last.closest("[data-line]")!.getBoundingClientRect().bottom;
    setMarks({
      start: { x: a.left - 12, y: a.top + 12 },
      end: { x: Math.min(end, code.getBoundingClientRect().right - 12) - 6, y: bottom + 12 },
      menuTop: Math.min(bottom + 51, window.innerHeight - 330),
    });
  }, [range, source]);

  const act = (action: LineAction) => {
    if (!range) return;
    onLines(action, range);
    clear();
  };
  const lineLabel = range ? (range[0] === range[1] ? `line ${range[0]}` : `lines ${range[0]}–${range[1]}`) : "";

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-40 flex flex-col bg-surface text-foreground">
      <header className="flex h-[52px] shrink-0 items-center gap-1 border-b border-divider ps-1 pe-2">
        <button type="button" aria-label="Back to files" className={tap} onClick={onBack}>
          <ChevronLeft aria-hidden className="size-[22px] text-foreground rtl:rotate-180" />
        </button>
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <h2 className="truncate text-[16px] leading-[22px] font-medium">{title}</h2>
          <p className="truncate text-[12px] leading-4 text-muted-foreground">{subtitle}</p>
        </div>
        <button type="button" aria-label={readOnly ? "Open in the editor" : "Edit"} className={tap} onClick={onEdit}>
          <Pencil aria-hidden className="size-5 text-ink-secondary" />
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4">
        <div
          ref={codeRef}
          role="region"
          aria-label="SQL"
          aria-description="Touch and hold a line to select it; drag to select more"
          className="shrink-0 rounded-[10px] bg-subtle py-2.5 pe-3 type-mono leading-5 select-none [-webkit-touch-callout:none]"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onContextMenu={(event) => {
            event.preventDefault();
            const line = lineAt(event.clientX, event.clientY);
            if (line === null) return;
            if (!range || line < range[0] || line > range[1]) select(line, line);
            setMenuOpen(true);
          }}
        >
          {lines.map((text, index) => {
            const number = index + 1;
            const on = range !== null && number >= range[0] && number <= range[1];
            return (
              <div key={index} data-line={number} className={cn("flex min-h-5 items-start gap-2.5 leading-5", on && "bg-lake-subtle")}>
                <span aria-hidden className="w-8 shrink-0 text-end text-disabled">
                  {number}
                </span>
                <span data-text className="min-w-0 flex-1 break-words whitespace-pre-wrap text-foreground">
                  <CodeText text={text} />
                </span>
              </div>
            );
          })}
        </div>

        {result ? (
          <>
            <div className="flex shrink-0 items-center gap-2">
              <div className="flex min-w-0 flex-1 flex-col">
                <h3 className="text-[14px] leading-5 font-medium">Results</h3>
                <p className="truncate text-[12px] leading-4 text-muted-foreground tabular-nums">{resultCaption(result, ranAt)}</p>
              </div>
              {result.success && result.columns.length ? (
                <div role="radiogroup" aria-label="Show results as" className="flex h-11 w-[140px] shrink-0 gap-0.5 rounded-[10px] bg-muted p-[3px]">
                  {(["table", "cards"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={view === value}
                      onClick={() => setView(value)}
                      className={cn(
                        "flex h-[38px] flex-1 items-center justify-center rounded-lg text-[14px] leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        view === value ? "border border-border bg-surface font-medium text-foreground" : "text-ink-secondary",
                      )}
                    >
                      {value === "table" ? "Table" : "Cards"}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            {!result.success ? (
              <div className="shrink-0">{errorView}</div>
            ) : result.columns.length === 0 ? (
              <p className="shrink-0 text-[14px] leading-5 text-ink-secondary">
                {(result.affected_rows ?? 0).toLocaleString()} {result.affected_rows === 1 ? "row" : "rows"} changed.
              </p>
            ) : result.rows.length === 0 ? (
              <p className="shrink-0 text-[14px] leading-5 text-ink-secondary">The query returned no rows.</p>
            ) : view === "cards" ? (
              <ResultCards result={result} />
            ) : (
              <ResultTable result={result} />
            )}
          </>
        ) : running ? (
          <p role="status" className="shrink-0 text-[14px] leading-5 text-muted-foreground">
            Running…
          </p>
        ) : null}
      </div>

      <footer className="flex shrink-0 gap-2 border-t border-border bg-surface px-3 pt-2 pb-[max(8px,env(safe-area-inset-bottom))]">
        <button
          type="button"
          disabled={running}
          className={cn(tapButton, "min-w-0 flex-1 bg-primary text-primary-foreground hover:bg-primary-hover disabled:opacity-60")}
          onClick={onRun}
        >
          <Play aria-hidden className="size-[18px] shrink-0" />
          Run
        </button>
        <button
          type="button"
          disabled={running}
          className={cn(tapButton, "shrink-0 border border-input bg-surface hover:bg-muted disabled:opacity-60")}
          onClick={onRunAll}
        >
          <ListChecks aria-hidden className="size-[18px] shrink-0" />
          Run all
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger aria-label="More" className={cn(tap, "text-ink-secondary")}>
            <Ellipsis aria-hidden className="size-5" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" sideOffset={6} className="z-[60] w-56">
            {more.map((item) => (
              <DropdownMenuItem key={item.label} disabled={item.disabled} onSelect={item.onSelect}>
                {item.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </footer>

      {range && marks ? (
        <>
          {[marks.start, marks.end].map((mark, index) => (
            <span
              key={index}
              aria-hidden
              className="pointer-events-none fixed flex w-3 flex-col items-center"
              style={{ left: mark.x, top: mark.y }}
            >
              <span className="size-2.5 rounded-full bg-lake" />
              <span className="h-4 w-0.5 bg-lake" />
            </span>
          ))}
        </>
      ) : null}

      {menuOpen && range && marks ? (
        <div className="fixed inset-0 z-10" onPointerDown={clear}>
          <div
            role="menu"
            aria-label={`Selected ${lineLabel}`}
            className="absolute left-1/2 flex w-[262px] -translate-x-1/2 flex-col rounded-[14px] outline-none border border-border bg-surface p-1.5 shadow-[0_12px_32px_rgb(24_24_27/0.16)]"
            style={{ top: marks.menuTop }}
            tabIndex={-1}
            ref={(element) => element?.focus({ preventScroll: true })}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === "Escape") clear();
            }}
          >
            {MENU.map(({ action, label, icon: Icon, writes }) => {
              const disabled = Boolean(writes && readOnly);
              const ask = action === "ask";
              return (
                <button
                  key={action}
                  type="button"
                  role="menuitem"
                  disabled={disabled}
                  onClick={() => act(action)}
                  className={cn(
                    "flex w-full items-center gap-3 rounded-[10px] px-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                    ask ? "h-[52px] bg-selected" : "h-11 hover:bg-muted",
                  )}
                >
                  <Icon aria-hidden className={cn("size-[18px] shrink-0", ask ? "text-lake" : "text-ink-secondary")} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={cn("text-[14px] leading-5 font-medium", ask ? "text-lake" : "text-foreground")}>{label}</span>
                    {ask ? (
                      <span className="text-[12px] leading-4 text-muted-foreground">
                        Attach {lineLabel} to a chat
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
          <p
            className="absolute left-1/2 flex w-[262px] -translate-x-1/2 items-center gap-1.5 rounded-lg bg-muted px-2.5 py-1.5 text-[12px] leading-4 text-ink-secondary"
            style={{ top: marks.menuTop + 300 }}
          >
            <Hand aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            Long-press does what right-click does on desktop.
          </p>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
