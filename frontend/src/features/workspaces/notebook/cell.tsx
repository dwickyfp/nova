import { memo, useEffect, useState } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Code,
  Copy,
  Database,
  Ellipsis,
  GripVertical,
  LoaderCircle,
  MessageSquare,
  Minus,
  Play,
  Plus,
  Trash2,
  X,
} from "./icons";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/features/assistant/markdown";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { CellEditor, type CellKeyAction } from "./cell-editor";
import { formatDuration } from "./helpers";
import { CellOutputs } from "./outputs";
import type { CellOutput, CellKind, NotebookCell, SqlEngine } from "./types";
import type { CellRun } from "./use-notebook";

const KIND_LABEL: Record<CellKind, string> = {
  python: "Python",
  sql: "SQL",
  markdown: "Markdown",
};

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="tabular-nums">{((now - since) / 1000).toFixed(1)} s</span>;
}

/** Rows of the first table a run returned, for the "142 ms · 3 rows" line. */
function rowCount(run: CellRun): number | null {
  const table = run.outputs.find((output) => output.type === "table");
  if (!table || table.type !== "table") return null;
  return table.table.total_rows ?? table.table.rows.length;
}

/** Why a saved output no longer matches what the cell would produce now. */
function staleLabel(cell: NotebookCell, run: CellRun) {
  return run.sourceRevision && run.sourceRevision !== cell.source_revision
    ? "Not run since edit"
    : "Not run in this runtime";
}

function statusLine(cell: NotebookCell, run: CellRun | undefined, stale: boolean) {
  if (!run) return null;
  // Saved output no longer matches the code or the live runtime.
  if (stale && (run.status === "succeeded" || run.status === "failed")) {
    return <span>{staleLabel(cell, run)}</span>;
  }
  switch (run.status) {
    case "queued":
      return <span>Queued</span>;
    case "running":
      return (
        <span className="inline-flex items-center gap-1">
          <LoaderCircle aria-hidden className="size-3 animate-spin" />
          Running
          {run.startedAt ? (
            <>
              {" · "}
              <Elapsed since={run.startedAt} />
            </>
          ) : null}
        </span>
      );
    case "succeeded": {
      const rows = rowCount(run);
      return (
        <span aria-label="Last run duration">
          {formatDuration(run.durationMs)}
          {rows != null ? ` · ${rows.toLocaleString("en-US")} ${rows === 1 ? "row" : "rows"}` : ""}
        </span>
      );
    }
    case "failed":
      return <span className="text-destructive">Failed</span>;
    case "timeout":
      return <span className="text-destructive">Stopped: took too long</span>;
    case "cancelled":
      return <span>{run.message ?? "Stopped"}</span>;
    case "skipped":
      return <span>Skipped because an earlier cell failed</span>;
    case "lost":
      return <span className="text-destructive">The runtime stopped while this ran</span>;
    default:
      return null;
  }
}

export type CellCommand =
  | "run"
  | "run-above"
  | "run-below"
  | "stop"
  | "move-up"
  | "move-down"
  | "move-top"
  | "move-bottom"
  | "duplicate"
  | "clear"
  | "collapse"
  | "ask-astro"
  | "delete";

type CellProps = {
  cell: NotebookCell;
  index: number;
  count: number;
  run: CellRun | undefined;
  /** The output no longer shows what this cell would produce now. */
  stale?: boolean;
  /** The output is folded to one line ("Collapse output"). */
  collapsed?: boolean;
  /** Shown under a heading Markdown cell: who keeps the notebook and when it changed. */
  byline?: React.ReactNode;
  active: boolean;
  editing: boolean;
  canEdit: boolean;
  canRun: boolean;
  onSelect: (cellId: string, edit: boolean) => void;
  onSource: (cellId: string, source: string) => void;
  onKind: (cellId: string, kind: CellKind) => void;
  onName: (cellId: string, name: string | null) => void;
  onTitle?: (cellId: string, title: string | null) => void;
  onEngine: (cellId: string, engine: SqlEngine) => void;
  onKey: (cellId: string, action: CellKeyAction) => void;
  onCommand: (cellId: string, command: CellCommand) => void;
  tableActions?: (cell: NotebookCell, output: Extract<CellOutput, { type: "table" }>) => React.ReactNode;
};

/** Text that commits on blur or Enter and reverts on Escape. */
function InlineField({
  value,
  label,
  placeholder,
  valid = () => true,
  onCommit,
  className,
  disabled,
}: {
  value: string | null;
  label: string;
  placeholder: string;
  valid?: (draft: string) => boolean;
  onCommit: (value: string | null) => void;
  className?: string;
  disabled?: boolean;
}) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const ok = valid(draft);
  return (
    <input
      aria-label={label}
      value={draft}
      spellCheck={false}
      disabled={disabled}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (!ok) {
          setDraft(value ?? "");
          return;
        }
        const next = draft.trim() || null;
        if (next !== (value ?? null)) onCommit(next);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        if (event.key === "Escape") {
          setDraft(value ?? "");
          (event.target as HTMLInputElement).blur();
        }
      }}
      placeholder={placeholder}
      className={cn(
        "min-w-0 rounded bg-transparent outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
        !ok && "text-destructive",
        className,
      )}
    />
  );
}

const RESULT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function ToolbarButton({
  label,
  shortcut,
  disabled,
  onClick,
  className,
  children,
}: {
  label: string;
  className?: string;
  shortcut?: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      className={className}
      aria-label={label}
      aria-keyshortcuts={shortcut === "Ctrl+Enter" ? "Control+Enter Meta+Enter" : undefined}
      title={shortcut ? `${label} (${shortcut})` : label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}


/** A Markdown cell's first-line heading, split off so the byline can sit under it. */
function splitHeading(source: string): [string, string] | null {
  const match = source.match(/^\s*(#\s+[^\n]+)\n?([\s\S]*)$/);
  return match ? [match[1], match[2]] : null;
}

const KIND_ICON = { python: Code, sql: Database, markdown: Code } as const;

export const NotebookCellView = memo(function NotebookCellView({
  cell,
  index,
  count,
  run,
  stale = false,
  collapsed = false,
  byline,
  active,
  editing,
  canEdit,
  canRun,
  onSelect,
  onSource,
  onKind,
  onName,
  onTitle,
  onEngine,
  onKey,
  onCommand,
  tableActions,
}: CellProps) {
  const running = run?.status === "running" || run?.status === "queued";
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: cell.id, disabled: running || !canEdit });
  const executable = cell.kind !== "markdown";
  const showEditor = cell.kind !== "markdown" || editing;
  const label = KIND_LABEL[cell.kind];
  const status = executable ? statusLine(cell, run, stale) : null;
  const first = index === 0;
  const last = index === count - 1;
  const other: CellKind = cell.kind === "python" ? "sql" : "python";
  const OtherIcon = KIND_ICON[other];
  const hasOutput = executable && !!run && run.outputs.length > 0;
  const heading = !showEditor && byline ? splitHeading(cell.source) : null;
  // Frame 03 draws the cell actions on the active cell only; other cells show
  // them on hover or focus, so their status sits at the right edge.
  const reveal =
    !active &&
    "-my-px hidden group-hover/cell:inline-flex group-focus-within/cell:inline-flex data-[state=open]:inline-flex";

  return (
    <div
      ref={setNodeRef}
      data-cell-id={cell.id}
      onKeyDownCapture={(event) => {
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) ||
            event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
        const target = event.target as HTMLElement;
        if (target.closest('[role="menu"], [role="listbox"], [role="combobox"]')) return;
        event.preventDefault();
        event.stopPropagation();
        if ((canRun || (!executable && canEdit)) && !running) onKey(cell.id, "run");
      }}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("group/cell relative", isDragging && "z-20 opacity-60")}
    >
      <div className="absolute top-1.5 -left-7 flex w-6 flex-col items-center">
        <button
          ref={setActivatorNodeRef}
          type="button"
          {...attributes}
          {...listeners}
          aria-roledescription="Movable cell"
          aria-keyshortcuts="ArrowUp ArrowDown Home End"
          aria-label={`Move ${label} cell ${index + 1} of ${count}`}
          title={
            running
              ? "A running cell cannot be moved"
              : "Drag to move, or press the arrow keys, Home or End"
          }
          onKeyDown={(event) => {
            const move: Record<string, CellCommand> = {
              ArrowUp: "move-up",
              ArrowDown: "move-down",
              Home: "move-top",
              End: "move-bottom",
            };
            const action = move[event.key];
            if (!action || running || !canEdit) return;
            if ((action === "move-up" || action === "move-top") && first) return;
            if ((action === "move-down" || action === "move-bottom") && last) return;
            event.preventDefault();
            event.stopPropagation();
            onCommand(cell.id, action);
          }}
          disabled={running || !canEdit}
          className="flex size-6 cursor-grab items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 active:cursor-grabbing disabled:cursor-not-allowed group-hover/cell:opacity-100"
        >
          <GripVertical className="size-3.5" />
        </button>
      </div>

      <div
        className={cn(
          // Frame 03 nbCell: padding 6 8 8 8 inside the 1 px border, gap 6,
          // radius 10; the active cell has a lake edge and a 3 px lake ring at 10%.
          "@container/cellbody relative flex min-w-0 flex-col gap-1.5 rounded-lg border",
          executable || editing ? "bg-surface px-2 pt-1.5 pb-2" : "px-[11px] py-[5px]",
          // Frame 03: the document heading starts at the top of the page.
          heading && "pt-0",
          active
            ? "border-lake ring-[3px] ring-lake/10"
            : executable || editing
              ? "border-border"
              : "border-transparent hover:border-border",
        )}
        onMouseDown={(event) => {
          // A press inside the editor keeps (or starts) editing; switching the
          // editor off and on again around the click made cells flicker and
          // closed a Markdown editor before the caret could land.
          const inEditor = (event.target as HTMLElement).closest("[data-cell-editor], [data-cell-preview]");
          if (inEditor) {
            if (!(active && editing)) onSelect(cell.id, true);
          } else if (!active || editing) {
            onSelect(cell.id, false);
          }
        }}
      >
        <div
          className={cn(
            // Frame 03: the header hugs its 20 px controls, 22 on the active cell
            // with its icon buttons.
            "relative flex min-h-5 min-w-0 flex-wrap items-center gap-x-1.5 px-0.5",
            !executable && !editing && !active && "absolute top-1 right-1 z-10 opacity-0 group-hover/cell:opacity-100 focus-within:opacity-100",
            !executable && !editing && active && "absolute top-1 right-1 z-10",
          )}
        >
          <Select
            value={cell.kind}
            disabled={!canEdit || running}
            onValueChange={(kind) => onKind(cell.id, kind as CellKind)}
          >
            <SelectTrigger size="sm" aria-label="Cell type" className="h-5 shrink-0 gap-[3px] rounded-[5px] border-0 bg-transparent px-1 type-caption text-ink-secondary shadow-none hover:bg-muted disabled:bg-transparent disabled:text-ink-secondary disabled:opacity-100 dark:bg-transparent dark:hover:bg-muted dark:disabled:bg-transparent [&_svg]:size-2.5">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["python", "sql", "markdown"] as const).map((kind) => (
                <SelectItem key={kind} value={kind}>{KIND_LABEL[kind]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {executable ? (
            <>
              <span className="type-caption text-muted-foreground">as</span>
              <InlineField
                value={cell.name}
                label={cell.kind === "sql" ? "Result name" : "Cell name"}
                placeholder="name"
                disabled={!canEdit}
                valid={(draft) => draft === "" || RESULT_NAME.test(draft)}
                onCommit={(name) => onName(cell.id, name)}
                className="h-5 max-w-48 min-w-10 px-0.5 type-mono text-lake [field-sizing:content] focus:text-foreground"
              />
            </>
          ) : null}
          {onTitle && executable ? (
            <InlineField
              value={cell.title ?? null}
              label="Cell title"
              placeholder="Add a title"
              disabled={!canEdit}
              onCommit={(title) => onTitle(cell.id, title)}
              // The frame draws no title row: the placeholder shows only while
              // the cell is hovered or the field has focus.
              className="order-3 h-5 w-full max-w-md basis-full px-1 type-caption text-muted-foreground placeholder:opacity-0 group-hover/cell:placeholder:opacity-100 focus:text-foreground focus:placeholder:opacity-100 @sm/cellbody:order-none @sm/cellbody:w-20 @sm/cellbody:flex-1 @sm/cellbody:basis-auto"
            />
          ) : (
            <span className="flex-1" />
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {status ? (
              <span
                className="hidden max-w-64 truncate type-caption text-muted-foreground tabular-nums @lg/cellbody:block"
                title={run?.executionCount ? `Run ${run.executionCount}` : undefined}
              >
                {status}
              </span>
            ) : null}
            {executable && running ? (
              <button
                type="button"
                aria-label="Stop this cell"
                className="rounded-xs type-caption text-lake outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onCommand(cell.id, "stop")}
              >
                Stop
              </button>
            ) : null}
            {executable && run?.status === "failed" && !running ? (
              <Button size="sm" variant="ghost" onClick={() => onCommand(cell.id, "ask-astro")}>
                <MessageSquare />
                Ask Astro
              </Button>
            ) : null}
            <div className="flex items-center gap-1">
              {executable && !running ? (
                <ToolbarButton
                  label="Run this cell"
                  className={cn(reveal)}
                  shortcut="Ctrl+Enter"
                  disabled={!canRun}
                  onClick={() => onCommand(cell.id, "run")}
                >
                  <Play />
                </ToolbarButton>
              ) : null}
              {executable && run?.status !== "failed" ? (
                <ToolbarButton
                  label="Ask Astro about this cell"
                  className={cn(reveal)}
                  onClick={() => onCommand(cell.id, "ask-astro")}
                >
                  <MessageSquare />
                </ToolbarButton>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className={cn(reveal, "data-[state=open]:ring-2 data-[state=open]:ring-lake")}
                    aria-label="Cell actions"
                  >
                    <Ellipsis />
                  </Button>
                </DropdownMenuTrigger>
                {/* Frame 03a places the menu at x 984, y 466: 13 px in from the ⋯ and 1 px under it. */}
                <DropdownMenuContent align="end" alignOffset={13} sideOffset={1} className="w-[230px]">
                  {executable ? (
                    <>
                      <DropdownMenuItem disabled={!canRun || running} onSelect={() => onCommand(cell.id, "run")}>
                        <Play className="size-4" />
                        Run cell
                        <DropdownMenuShortcut>⇧↵</DropdownMenuShortcut>
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!canRun} onSelect={() => onCommand(cell.id, "run-above")}>
                        <ArrowUp className="size-4" />
                        Run cells above
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!canRun} onSelect={() => onCommand(cell.id, "run-below")}>
                        <ArrowDown className="size-4" />
                        Run this and below
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuItem disabled={first || running || !canEdit} onSelect={() => onCommand(cell.id, "move-up")}>
                    <ChevronUp className="size-4" />
                    Move up
                    <DropdownMenuShortcut>⌥↑</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={last || running || !canEdit} onSelect={() => onCommand(cell.id, "move-down")}>
                    <ChevronDown className="size-4" />
                    Move down
                    <DropdownMenuShortcut>⌥↓</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!canEdit} onSelect={() => onCommand(cell.id, "duplicate")}>
                    <Copy className="size-4" />
                    Duplicate
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!canEdit || running} onSelect={() => onKind(cell.id, other)}>
                    <OtherIcon className="size-4" />
                    Change to {KIND_LABEL[other]}
                  </DropdownMenuItem>
                  {executable ? (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem disabled={!hasOutput} onSelect={() => onCommand(cell.id, "collapse")}>
                        {collapsed ? <Plus className="size-4" /> : <Minus className="size-4" />}
                        {collapsed ? "Expand output" : "Collapse output"}
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={!run || running} onSelect={() => onCommand(cell.id, "clear")}>
                        <X className="size-4" />
                        Clear output
                      </DropdownMenuItem>
                    </>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={running || !canEdit}
                    variant="destructive"
                    onSelect={() => onCommand(cell.id, "delete")}
                  >
                    <Trash2 className="size-4" />
                    Delete cell
                    <DropdownMenuShortcut>⌘⌫</DropdownMenuShortcut>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </div>

        {status ? (
          <p className="truncate px-0.5 type-caption text-muted-foreground @lg/cellbody:hidden">{status}</p>
        ) : null}
        {showEditor ? (
          // Frame 03: the source block is bg/subtle, radius 8, padding 4 0, with
          // a 2 px run-state line beside the line numbers.
          <div className="relative overflow-hidden rounded-md bg-subtle py-1">
            {executable ? (
              <span
                aria-hidden
                className={cn(
                  "pointer-events-none absolute top-1.5 bottom-1.5 left-[44px] z-20 w-0.5",
                  running
                    ? "bg-lake"
                    : stale && run
                      ? "bg-border-strong"
                      : run?.status === "succeeded"
                        ? "bg-status-success"
                        : run && ["failed", "timeout", "lost"].includes(run.status)
                          ? "bg-status-danger"
                          : "bg-transparent",
                )}
              />
            ) : null}
            <CellEditor
              cellId={cell.id}
              kind={cell.kind}
              value={cell.source}
              active={active && editing}
              readOnly={!canEdit}
              onActivate={() => onSelect(cell.id, true)}
              onChange={(value) => onSource(cell.id, value)}
              onKey={(action) => onKey(cell.id, action)}
            />
          </div>
        ) : (
          <div
            role="button"
            tabIndex={-1}
            aria-label="Edit Markdown cell"
            className="cursor-text type-body-prose text-ink-secondary [&_h1]:type-title-document [&_h1]:text-foreground [&_h2]:type-title-section [&_h2]:text-foreground [&_h3]:type-body-medium [&_h3]:text-foreground"
            onDoubleClick={() => onSelect(cell.id, true)}
          >
            {heading ? (
              <>
                <Markdown offline className="[&>:first-child]:mt-0 [&>:last-child]:mb-0">{heading[0]}</Markdown>
                <div className="mt-1.5 mb-5">{byline}</div>
                {heading[1].trim() ? (
                  <Markdown offline className="[&>:first-child]:mt-0 [&>:last-child]:mb-0">{heading[1]}</Markdown>
                ) : null}
              </>
            ) : cell.source.trim() ? (
              <Markdown offline className="[&>:first-child]:mt-0 [&>:last-child]:mb-0">{cell.source}</Markdown>
            ) : (
              <p className="text-muted-foreground">Double-click to write notes</p>
            )}
          </div>
        )}

        {cell.kind === "sql" && cell.engine === "lakespace" ? (
          <div className="flex min-h-5 min-w-0 items-center gap-2 px-1 type-caption text-muted-foreground">
            <span className="truncate">Runs in LakeSpace</span>
            <button
              type="button"
              disabled={!canEdit}
              className="shrink-0 rounded-xs text-lake underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onEngine(cell.id, "duckdb")}
            >
              Run in DuckDB
            </button>
          </div>
        ) : null}

        {hasOutput && collapsed ? (
          <button
            type="button"
            className="flex h-5 items-center gap-1 self-start rounded-xs px-1 type-caption text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onCommand(cell.id, "collapse")}
          >
            <Plus className="size-3" />
            Output hidden, show it
          </button>
        ) : hasOutput && run ? (
          <div className={cn("px-1 pt-1", stale && "opacity-70")}>
            <CellOutputs
              outputs={run.outputs}
              tableActions={tableActions ? (output) => tableActions(cell, output) : undefined}
            />
          </div>
        ) : executable && run?.outputsPending ? (
          <p className="px-1 type-caption text-muted-foreground">
            The last output is large; run the cell to see it again
          </p>
        ) : null}
      </div>
    </div>
  );
});
