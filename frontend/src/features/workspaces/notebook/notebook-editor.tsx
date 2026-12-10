import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  PointerSensor,
  closestCorners,
  useSensor,
  useSensors,
  type Announcements,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
  Boxes,
  CalendarClock,
  ChartColumn,
  ChevronDown,
  Code,
  Database,
  Download,
  Ellipsis,
  FileText,
  Keyboard,
  Link,
  ListTree,
  MessageSquare,
  PanelBottom,
  PanelLeft,
  Play,
  RotateCcw,
  Settings,
  Trash2,
  Type,
  Variable,
  X,
} from "./icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { formatDistanceToNowStrict } from "date-fns";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { RoleMenuItems } from "@/components/layout/role-menu";
import { UserAvatar } from "@/components/layout/nav-user";
import { useAuthStore } from "@/stores/auth-store";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { api, apiBase, authHeaders } from "@/lib/api-client";
import { AddToDatavizButton } from "@/features/studio/dataviz/add-to-dataviz";
import { cn } from "@/lib/utils";
import { RewriteReview } from "../rewrite-review";
import { notebookApi } from "./api";
import { cellForFile, columnKind, controlOwnsKey, isLive, LAKESPACE_TABLE_MIME } from "./helpers";
import { notebookHtml, notebookTaskSql } from "./export";
import { ShareDialog } from "../explorer/share-dialog";
import { workspaceApi } from "../explorer/api";
import { DescribedItem } from "../explorer/new-item-button";
import { NotebookCellView, type CellCommand } from "./cell";
import type { CellKeyAction } from "./cell-editor";
import { RuntimeControl } from "./runtime-control";
import { memoryLabel, useRuntimeMetrics } from "./runtime-metrics";
import { NotebookAstroSurface, type CellProposal } from "./astro";
import { NotebookSidePanel, type SidePanelTab } from "./side-panel";
import type { CellKind, CellOutput, NotebookCell, RunMode, RuntimeLimits, SqlEngine } from "./types";
import { insertPoint } from "./insert-point";
import { useNotebook, type CellRun, type NotebookModel } from "./use-notebook";

const SAVE_LABEL: Record<NotebookModel["saveState"], string> = {
  saved: "Saved",
  saving: "Saving",
  unsaved: "Unsaved changes",
  conflict: "Changed in another tab",
  error: "Not saved, retrying",
};

function quoteIdentifier(name: string) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, "``")}\``;
}

/** "2 min ago" for the byline under the notebook's heading. */
function editedAgo(iso: string | null | undefined) {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  if (Date.now() - date.getTime() < 60_000) return "just now";
  return `${formatDistanceToNowStrict(date)
    .replace(/ minutes?/, " min")
    .replace(/ hours?/, " h")
    .replace(/ seconds?/, " s")} ago`;
}

export function NotebookEditor({
  notebookId,
  filePanelOpen = true,
  onToggleFilePanel,
  onDeleted,
}: {
  notebookId: string;
  /** Whether the workspace file panel is open, for the status bar toggle. */
  filePanelOpen?: boolean;
  onToggleFilePanel?: () => void;
  /** Called with the notebook's id after it is deleted, so its tab closes. */
  onDeleted?: (entryIds: string[]) => void;
}) {
  const model = useNotebook(notebookId);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.auth.user);
  const sessionRole = user?.activeRole ?? "";
  const {
    cells,
    runs,
    runtime,
    stale,
    insertCell,
    moveCell,
    deleteCell,
  } = model;
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [panel, setPanel] = useState<SidePanelTab | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [width, setWidth] = useState(0);
  const [proposal, setProposal] = useState<CellProposal | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastKey = useRef<{ key: string; at: number } | null>(null);
  const askAstro = useRef<((prompt: string) => void) | null>(null);
  const registerAsk = useCallback((ask: (prompt: string) => void) => {
    askAstro.current = ask;
  }, []);

  useEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const ready = runtime.status === "READY" || runtime.status === "BUSY";
  const anyRunning = Object.values(runs).some(
    (run) => run.status === "running" || run.status === "queued",
  );
  const canRun = model.saveState !== "conflict";
  const canEdit = canRun && !model.viewOnly;

  const select = useCallback((cellId: string, edit: boolean) => {
    setActiveId(cellId);
    setEditing(edit);
  }, []);

  const focusCanvas = useCallback(() => {
    containerRef.current?.focus({ preventScroll: true });
  }, []);

  const ensureRuntime = useCallback(async () => {
    if (isLive(runtime.status)) return;
    toast.message("Starting the runtime first", {
      description: "Python and DuckDB start in an isolated runtime for this notebook",
    });
    await model.startRuntime();
  }, [model, runtime.status]);

  const runCells = useCallback(
    async (mode: RunMode, cellId?: string, onError: "stop" | "continue" = "stop") => {
      try {
        await ensureRuntime();
        const response = await model.run(mode, cellId, onError);
        if (!response.executions.length) {
          toast.message("Nothing to run", { description: "There are no Python or SQL cells with code here" });
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "The cells could not run");
      }
    },
    [ensureRuntime, model],
  );

  const announce = useCallback((text: string) => setAnnouncement(text), []);

  const command = useCallback(
    (cellId: string, action: CellCommand) => {
      const index = cells.findIndex((c) => c.id === cellId);
      switch (action) {
        case "run":
          void runCells("cell", cellId);
          break;
        case "run-above":
          void runCells("above", cellId);
          break;
        case "run-below":
          void runCells("below", cellId);
          break;
        case "stop": {
          const run = runs[cellId];
          if (run) void model.cancel(run.executionId);
          break;
        }
        case "move-up":
          moveCell(cellId, index - 1);
          announce(`Moved cell ${index + 1} to position ${index} of ${cells.length}`);
          break;
        case "move-down":
          moveCell(cellId, index + 1);
          announce(`Moved cell ${index + 1} to position ${index + 2} of ${cells.length}`);
          break;
        case "move-top":
          moveCell(cellId, 0);
          announce(`Moved cell ${index + 1} to the top`);
          break;
        case "move-bottom":
          moveCell(cellId, cells.length - 1);
          announce(`Moved cell ${index + 1} to the bottom`);
          break;
        case "duplicate": {
          const id = model.duplicateCell(cellId);
          if (id) select(id, false);
          break;
        }
        case "clear":
          model.clearOutputs(cellId);
          break;
        case "collapse":
          setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(cellId)) next.delete(cellId);
            else next.add(cellId);
            return next;
          });
          break;
        case "ask-astro":
          askAstro.current?.(
            runs[cellId]?.status === "failed"
              ? `Explain why cell ${index + 1} failed and propose a fix for it.`
              : `Help me with cell ${index + 1}: explain what it does and suggest an improvement.`,
          );
          break;
        case "delete": {
          const next = cells[index + 1] ?? cells[index - 1];
          deleteCell(cellId);
          setActiveId(next?.id ?? null);
          toast.message("Cell deleted", {
            action: { label: "Undo", onClick: () => model.undo() },
          });
          break;
        }
      }
    },
    [announce, cells, deleteCell, model, moveCell, runCells, runs, select],
  );

  const addCell = useCallback(
    (kind: CellKind, index: number, source = "", title: string | null = null) => {
      const id = insertCell(kind, index, source, null, "duckdb", title);
      setActiveId(id);
      setEditing(kind !== "markdown" || !source);
      return id;
    },
    [insertCell],
  );

  const onCellKey = useCallback(
    (cellId: string, action: CellKeyAction) => {
      const index = cells.findIndex((c) => c.id === cellId);
      if (action === "escape") {
        setEditing(false);
        focusCanvas();
        return;
      }
      const cell = cells[index];
      if (cell && cell.kind !== "markdown") void runCells("cell", cellId);
      if (cell?.kind === "markdown") setEditing(false);
      if (action === "run-next") {
        const next = cells[index + 1];
        if (next) select(next.id, next.kind !== "markdown");
        else addCell("python", index + 1);
      } else if (action === "run-insert") {
        addCell("python", index + 1);
      }
    },
    [addCell, cells, focusCanvas, runCells, select],
  );

  // Cells are memoized: hand them handlers that never change identity, so
  // typing in one cell re-renders that cell only, not the whole notebook.
  const latest = useRef({ onCellKey, command, updateCell: model.updateCell });
  latest.current = { onCellKey, command, updateCell: model.updateCell };
  const cellHandlers = useMemo(
    () => ({
      onKind: (id: string, kind: CellKind) => latest.current.updateCell(id, { kind }),
      onName: (id: string, name: string | null) => latest.current.updateCell(id, { name }),
      onTitle: (id: string, title: string | null) => latest.current.updateCell(id, { title }),
      onEngine: (id: string, engine: SqlEngine) =>
        latest.current.updateCell(id, { engine }),
      onKey: (id: string, action: CellKeyAction) => latest.current.onCellKey(id, action),
      onCommand: (id: string, action: CellCommand) => latest.current.command(id, action),
    }),
    [],
  );

  // Command mode: keys on the canvas while no editor has focus.
  const onCanvasKey = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement;
      if (target.closest('.monaco-editor, [role="combobox"], [role="listbox"]') || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) {
        return;
      }
      const meta = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (meta && key === "z" && !event.shiftKey && !target.closest("[role=menu]")) {
        event.preventDefault();
        const label = model.undo();
        if (label) announce(`Undid: ${label}`);
        return;
      }
      // Menus and drag handles own their other keys (a handle moves its cell).
      if (target.closest("[role=menu]") || target.closest("[aria-roledescription]")) return;
      const index = activeId ? cells.findIndex((c) => c.id === activeId) : -1;
      const cell = index >= 0 ? cells[index] : null;
      const now = Date.now();
      if (event.key === "Enter" && event.shiftKey && meta) {
        event.preventDefault();
        if (canRun && cells.length) void runCells("all");
        return;
      }
      if (event.key === "Enter" && event.shiftKey && cell) {
        event.preventDefault();
        onCellKey(cell.id, "run-next");
        return;
      }
      if (event.key === "Enter" && meta && cell) {
        event.preventDefault();
        onCellKey(cell.id, "run");
        return;
      }
      if (meta && event.key === "Backspace" && cell && canEdit) {
        event.preventDefault();
        command(cell.id, "delete");
        return;
      }
      if ((event.altKey || (meta && event.shiftKey)) && cell && canEdit && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        event.preventDefault();
        const up = event.key === "ArrowUp";
        if (up ? index > 0 : index < cells.length - 1) command(cell.id, up ? "move-up" : "move-down");
        return;
      }
      if (meta || event.altKey) return;
      // Plain keys on a button or link (cell actions, the insert row, the
      // outline) belong to that control: Enter there must not open the editor.
      if (controlOwnsKey(target, event.currentTarget)) return;
      if (event.key === "Enter" && cell) {
        event.preventDefault();
        setEditing(true);
        return;
      }
      if (event.key === "ArrowDown" || key === "j") {
        event.preventDefault();
        const next = cells[Math.min(cells.length - 1, index + 1)];
        if (next) select(next.id, false);
        return;
      }
      if (event.key === "ArrowUp" || key === "k") {
        event.preventDefault();
        const previous = cells[Math.max(0, index - 1)];
        if (previous) select(previous.id, false);
        return;
      }
      if (!canEdit) return;
      if (key === "a") {
        event.preventDefault();
        addCell("python", Math.max(0, index));
      } else if (key === "b") {
        event.preventDefault();
        addCell("python", index + 1);
      } else if (cell && (key === "m" || key === "y" || key === "p" || key === "s")) {
        event.preventDefault();
        model.updateCell(cell.id, { kind: key === "m" ? "markdown" : key === "s" ? "sql" : "python" });
      } else if (cell && key === "d") {
        event.preventDefault();
        if (lastKey.current?.key === "d" && now - lastKey.current.at < 600) {
          command(cell.id, "delete");
          lastKey.current = null;
          return;
        }
      } else if (event.key === "?") {
        setShortcutsOpen(true);
      }
      lastKey.current = { key, at: now };
    },
    [activeId, addCell, announce, canEdit, canRun, cells, command, model, onCellKey, runCells, select],
  );

  // ── Drag and drop: cells, data files and catalog tables ────────────────
  // Pointer drags use dnd-kit; keys on a handle move the cell directly
  // (arrow keys, Home, End), which stays exact for cells of any height.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  const position = useCallback(
    (id: string | number) => cells.findIndex((c) => c.id === id) + 1,
    [cells],
  );
  const announcements: Announcements = useMemo(
    () => ({
      onDragStart: ({ active }) => `Picked up cell ${position(active.id)}`,
      onDragOver: ({ active, over }) =>
        over ? `Cell ${position(active.id)} is over position ${position(over.id)}` : "",
      onDragEnd: ({ active, over }) =>
        over ? `Moved cell ${position(active.id)} to position ${position(over.id)}` : "Move cancelled",
      onDragCancel: ({ active }) => `Move cancelled, cell ${position(active.id)} returned`,
    }),
    [position],
  );

  const onDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (!over || active.id === over.id) return;
      const to = cells.findIndex((c) => c.id === over.id);
      if (to >= 0) {
        moveCell(String(active.id), to);
      }
    },
    [cells, moveCell],
  );

  const insertIndexFromEvent = useCallback(
    (event: React.DragEvent) => {
      const nodes = Array.from(
        containerRef.current?.querySelectorAll<HTMLElement>("[data-cell-id]") ?? [],
      );
      const index = nodes.findIndex((node) => {
        const box = node.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2;
      });
      return index === -1 ? cells.length : index;
    },
    [cells.length],
  );

  const onDrop = useCallback(
    async (event: React.DragEvent) => {
      setDropActive(false);
      const table = event.dataTransfer.getData(LAKESPACE_TABLE_MIME);
      const index = insertIndexFromEvent(event);
      if (table) {
        event.preventDefault();
        try {
          const ref = JSON.parse(table) as { database: string; schema: string; name: string };
          const qualified = [ref.database, ref.schema, ref.name].filter(Boolean).map(quoteIdentifier).join(".");
          addCell("sql", index, `SELECT *\nFROM ${qualified}\nLIMIT 100`, "lakespace");
          toast.message("Preview query added", { description: "Run it to see the first rows; nothing is copied until you do" });
        } catch {
          toast.error("That item cannot be added to a notebook");
        }
        return;
      }
      const files = Array.from(event.dataTransfer.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      for (const file of files) {
        const lower = file.name.toLowerCase();
        if (lower.endsWith(".sql")) {
          addCell("sql", index, await file.text());
          continue;
        }
        const folder = lower.endsWith(".py") ? "src" : "data";
        const pending = toast.loading(`Uploading ${file.name}`);
        try {
          const uploaded = await notebookApi.upload(notebookId, file, folder);
          const starter = cellForFile(uploaded.relative_path);
          if (starter) {
            addCell(starter.kind, index, starter.source);
            toast.success(`${file.name} added`, { id: pending, description: `Saved to ${uploaded.relative_path}` });
          } else {
            toast.success(`${file.name} saved to ${uploaded.relative_path}`, {
              id: pending,
              description: lower.endsWith(".py")
                ? `Import it in Python with: import ${file.name.replace(/\.py$/i, "")}`
                : undefined,
            });
          }
        } catch (error) {
          toast.error(error instanceof Error ? error.message : `${file.name} could not be uploaded`, { id: pending });
        }
      }
    },
    [addCell, insertIndexFromEvent, model, notebookId],
  );

  async function exportNotebook() {
    try {
      await model.flush();
      const response = await fetch(`${apiBase()}${notebookApi.exportUrl(notebookId)}`, {
        headers: authHeaders(),
      });
      if (!response.ok) throw new Error("export");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = model.title || "notebook.ipynb";
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error("The notebook could not be exported");
    }
  }

  async function restartAndRunAll() {
    try {
      await model.restartRuntime();
      await runCells("all");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The kernel could not restart");
    }
  }

  function exportHtml() {
    const blob = new Blob([notebookHtml(model.title, cells, runs)], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${model.title.replace(/\.ipynb$/i, "") || "notebook"}.html`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function copyLink() {
    const url = new URL(window.location.href);
    url.search = "";
    url.searchParams.set("file", notebookId);
    void navigator.clipboard.writeText(url.toString());
    toast.success("Link copied");
  }

  async function scheduleAsTask() {
    await model.flush();
    let packages: string[] = [];
    try {
      const response = await queryClient.fetchQuery({
        queryKey: ["notebook-packages", notebookId],
        queryFn: () => notebookApi.packages(notebookId),
      });
      packages = response.requested.map((item) => item.name);
    } catch {
      // The task can still be written; packages are listed when known.
    }
    void navigate({
      to: "/workspaces",
      search: { q: notebookTaskSql(model.title, cells, packages) },
    });
  }

  async function deleteNotebook() {
    try {
      await model.flush();
      await workspaceApi.remove(notebookId);
      if (model.space) {
        await queryClient.invalidateQueries({ queryKey: ["workspace-space-tree", model.space.id] });
      }
      toast.success(`${model.title} deleted`);
      onDeleted?.([notebookId]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The notebook could not be deleted");
    }
  }

  const focusCell = useCallback(
    (cellId: string) => {
      select(cellId, false);
      containerRef.current
        ?.querySelector(`[data-cell-id="${cellId}"]`)
        ?.scrollIntoView({ block: "center" });
    },
    [select],
  );

  const applyProposal = useCallback(
    (run: boolean) => {
      if (!proposal) return;
      let cellId = proposal.targetCellId;
      const target = cells.find((c) => c.id === proposal.targetCellId);
      if (proposal.mode === "replace" && target) {
        if (target.kind !== proposal.kind || (proposal.title && proposal.title !== target.title)) {
          model.updateCell(target.id, {
            kind: proposal.kind,
            ...(proposal.title ? { title: proposal.title } : {}),
          });
        }
        model.updateSource(target.id, proposal.source);
      } else {
        const index = target ? cells.findIndex((c) => c.id === target.id) + 1 : cells.length;
        cellId = addCell(proposal.kind, index, proposal.source, proposal.title);
        setEditing(false);
      }
      setProposal(null);
      if (run && proposal.kind !== "markdown") void runCells("cell", cellId);
    },
    [addCell, cells, model, proposal, runCells],
  );

  // A table whose query reads only LakeSpace catalogs can become a Dataviz chart:
  // the worker checked that LakeSpace runs it (``lakespace_sql``), and Dataviz confirms
  // again before showing the button.
  const tableActions = useCallback(
    (cell: NotebookCell, output: Extract<CellOutput, { type: "table" }>) => {
      const run = runs[cell.id];
      if (
        cell.kind !== "sql" ||
        !output.table.lakespace_sql ||
        !run ||
        run.status !== "succeeded" ||
        stale.has(cell.id)
      ) {
        return null;
      }
      return (
        <AddToDatavizButton
          locator={{
            thread_id: `notebook:${notebookId}`,
            message_id: run.executionId,
            content_id: "table",
          }}
        />
      );
    },
    [notebookId, runs, stale],
  );

  const outline = useMemo(
    () =>
      cells.map((cell, index) => {
        const heading =
          cell.kind === "markdown" ? cell.source.match(/^\s*#{1,6}\s+(.+)$/m)?.[1]?.trim() : undefined;
        const fallback = `${cell.kind === "sql" ? "SQL" : cell.kind === "python" ? "Python" : "Note"} cell ${index + 1}`;
        return {
          id: cell.id,
          label: cell.title || heading || cell.name || fallback,
          mono: !cell.title && !heading && Boolean(cell.name),
          titled: Boolean(cell.title || heading),
          active: cell.id === activeId,
        };
      }),
    [activeId, cells],
  );

  const narrow = width > 0 && width < 900;
  const author = model.space?.owner || user?.username || "";
  const edited = editedAgo(model.entry?.updated_at);
  const headingCell = cells[0]?.kind === "markdown" ? cells[0].id : null;
  const insertAfter = insertPoint(cells, runs);
  const metrics = useRuntimeMetrics(notebookId, ready);
  const codeCells = cells.filter((cell) => cell.kind !== "markdown").length;
  const runningCount = Object.values(runs).filter(
    (run) => run.status === "running" || run.status === "queued",
  ).length;

  if (model.loading) {
    return <p className="px-6 py-6 type-body text-muted-foreground">Opening notebook</p>;
  }
  if (model.loadError) {
    return (
      <div className="px-6 py-6">
        <EmptyState
          variant="error"
          title="The notebook could not be opened"
          description={model.loadError}
          action={<Button size="sm" variant="outline" onClick={() => void model.reload()}>Try again</Button>}
        />
      </div>
    );
  }

  const byline = (
    <span className="flex items-center gap-2">
      <UserAvatar name={author} className="size-5" />
      <span className="type-caption text-muted-foreground">
        {author}
        {edited ? ` · edited ${edited}` : ""}
      </span>
    </span>
  );

  return (
    <div className="@container/editor relative flex min-h-0 flex-1 flex-col">
      {/* Frame 03 toolbar: 38 high, padding 0 8 0 10, gap 6. The divider under it
          belongs to the notebook area, drawn inside its top padding. */}
      <div
        role="toolbar"
        aria-label="Notebook toolbar"
        className="flex h-[38px] shrink-0 items-center gap-1.5 pr-2 pl-2.5"
      >
        <RuntimeControl
          notebookId={notebookId}
          runtime={runtime}
          limits={model.limits}
          metrics={metrics}
          anyRunning={anyRunning}
          packageEvents={model.packageEvents}
          onStart={model.startRuntime}
          onStop={model.stopRuntime}
          onRestart={model.restartRuntime}
          onInterrupt={async () => {
            await model.cancel();
          }}
        />
        <button
          type="button"
          className="flex h-6 shrink-0 items-center gap-[5px] rounded-sm px-1.5 type-caption text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Packages"
          aria-pressed={panel === "packages"}
          onClick={() => setPanel((current) => (current === "packages" ? null : "packages"))}
        >
          <Boxes className="size-3 text-muted-foreground" />
          <span className="hidden @2xl/editor:inline">Packages</span>
          <ChevronDown className="size-[11px] text-muted-foreground" />
        </button>
        <span
          className={cn(
            "min-w-0 truncate type-caption",
            model.saveState === "conflict" || model.saveState === "error"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
          role="status"
        >
          {model.viewOnly ? "View only, you can run it" : SAVE_LABEL[model.saveState]}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {/*
            The session role, as in the SQL editor: the runtime reads data as
            this role, so switching it here switches it everywhere.
          */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`Active role: ${sessionRole || "No role"}`}
                title="The role this notebook reads data as"
                className="hidden h-[26px] shrink-0 items-center gap-[5px] rounded-[7px] border border-border bg-surface pr-1.5 pl-2 outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-ring @3xl/editor:flex"
              >
                <span aria-hidden className="size-1.5 rounded-full bg-status-success" />
                <span className="type-caption text-ink-secondary">{sessionRole || "No role"}</span>
                <ChevronDown aria-hidden className="size-[11px] text-muted-foreground" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={6} className="w-56">
              <RoleMenuItems />
            </DropdownMenuContent>
          </DropdownMenu>
          <DatabasePicker
            value={model.database}
            disabled={model.viewOnly}
            onChange={model.setDatabase}
          />
          {model.space && model.space.permission === "owner" ? (
            <Button size="sm" variant="secondary" onClick={() => setShareOpen(true)}>
              Share
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={!canRun || !cells.length}
            aria-keyshortcuts="Shift+Meta+Enter Shift+Control+Enter"
            onClick={() => void runCells("all")}
          >
            <Play />
            Run all
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Notebook menu"
                title="Notebook menu"
                className="data-[state=open]:ring-2 data-[state=open]:ring-lake"
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            {/* Frame 03d places the menu at x 1194, y 124. */}
            <DropdownMenuContent align="end" alignOffset={-1} sideOffset={5} className="w-[230px]">
              <DropdownMenuItem disabled={!canRun || !cells.length} onSelect={() => void runCells("all")}>
                <Play />
                Run all
                <DropdownMenuShortcut>⇧⌘↵</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canRun || !cells.length || !ready}
                onSelect={() => void restartAndRunAll()}
              >
                <RotateCcw />
                Restart and run all
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => model.clearOutputs()}>
                <X />
                Clear all outputs
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!cells.length} onSelect={() => void scheduleAsTask()}>
                <CalendarClock />
                Schedule as a task
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void exportNotebook()}>
                <Download />
                Export as .ipynb
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={exportHtml}>
                <FileText />
                Export as HTML
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={copyLink}>
                <Link />
                Copy link
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setSettingsOpen(true)}>
                <Settings />
                Notebook settings
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={!canEdit}
                onSelect={() => setDeleteOpen(true)}
              >
                <Trash2 />
                Delete notebook
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {model.saveState === "conflict" ? (
        <div role="alert" className="flex items-center gap-3 border-t border-warning/30 bg-warning/10 px-4 py-2 type-body text-warning-strong">
          This notebook changed in another tab. Your last edits were not saved.
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => void model.reload()}>
            <RotateCcw className="size-4" />
            Load the latest
          </Button>
        </div>
      ) : null}
      {runtime.status === "LOST" ? (
        <div role="alert" className="border-t border-destructive/25 bg-destructive/5 px-4 py-2 type-body text-destructive">
          The runtime stopped. Files are saved, but variables have to be computed again.
        </div>
      ) : null}

      <div className="relative flex min-h-0 flex-1 border-t border-divider">
        <div
          ref={containerRef}
          tabIndex={0}
          role="list"
          aria-label="Notebook cells"
          onKeyDown={onCanvasKey}
          onDragOver={(event) => {
            const types = event.dataTransfer.types;
            if (types.includes("Files") || types.includes(LAKESPACE_TABLE_MIME)) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
              setDropActive(true);
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropActive(false);
          }}
          onDrop={(event) => void onDrop(event)}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto outline-none",
            dropActive && "bg-subtle",
          )}
        >
          <div className="mx-auto flex w-full max-w-[780px] flex-col gap-0 px-5 pt-[17px] pb-10">
            {cells.length === 0 ? (
              <EmptyState
                title="Start an analysis"
                description="Add a SQL, Python or Markdown cell, or drop a CSV or Parquet file here"
                action={
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => addCell("sql", 0)}>SQL</Button>
                    <Button size="sm" variant="outline" onClick={() => addCell("python", 0)}>Python</Button>
                    <Button size="sm" variant="outline" onClick={() => addCell("markdown", 0)}>Markdown</Button>
                  </div>
                }
              />
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCorners}
                onDragEnd={onDragEnd}
                accessibility={{ announcements }}
              >
                <SortableContext items={cells.map((c) => c.id)} strategy={verticalListSortingStrategy}>
                  {cells.map((cell, index) => (
                    <div key={cell.id} role="listitem">
                      {proposal?.mode === "replace" && proposal.targetCellId === cell.id ? (
                        <ProposalReview
                          proposal={proposal}
                          onCancel={() => setProposal(null)}
                          onApply={() => applyProposal(false)}
                          onApplyAndRun={() => applyProposal(true)}
                        />
                      ) : null}
                      <NotebookCellView
                        cell={cell}
                        index={index}
                        count={cells.length}
                        run={runs[cell.id]}
                        stale={stale.has(cell.id)}
                        collapsed={collapsed.has(cell.id)}
                        byline={cell.id === headingCell ? byline : undefined}
                        active={activeId === cell.id}
                        editing={activeId === cell.id && editing}
                        canEdit={canEdit}
                        canRun={canRun}
                        onSelect={select}
                        onSource={model.updateSource}
                        onKind={cellHandlers.onKind}
                        onName={cellHandlers.onName}
                        onTitle={cellHandlers.onTitle}
                        onEngine={cellHandlers.onEngine}
                        onKey={cellHandlers.onKey}
                        onCommand={cellHandlers.onCommand}
                        tableActions={tableActions}
                      />
                      {proposal?.mode === "insert_below" && proposal.targetCellId === cell.id ? (
                        <ProposalReview
                          proposal={proposal}
                          onCancel={() => setProposal(null)}
                          onApply={() => applyProposal(false)}
                          onApplyAndRun={() => applyProposal(true)}
                        />
                      ) : null}
                      <InsertBar
                        inFlow={cell.id === insertAfter}
                        disabled={!canEdit}
                        role={runtime.active_role || sessionRole}
                        chartSource={chartSourceBefore(cells, runs, index + 1)}
                        onInsert={(kind, source) => addCell(kind, index + 1, source)}
                        onAskAstro={() =>
                          askAstro.current?.(
                            `Write a new cell to add after cell ${index + 1} of this notebook. Ask me what it should do if that is not clear.`,
                          )
                        }
                      />
                    </div>
                  ))}
                </SortableContext>
              </DndContext>
            )}
            {dropActive ? (
              <p className="pointer-events-none sticky bottom-4 mx-auto rounded-md border border-border bg-popover px-3 py-1.5 type-body text-foreground shadow-sm">
                Drop to add to this notebook
              </p>
            ) : null}
          </div>
        </div>
        {!panel && cells.length ? (
          <nav aria-label="Outline" className="hidden w-[168px] shrink-0 flex-col gap-0.5 overflow-y-auto border-l border-divider pt-[17px] pr-3 pb-[18px] pl-[11px] @4xl/editor:flex">
            <span className="mb-2 type-caption text-muted-foreground">Outline</span>
            {outline.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-current={item.active ? "true" : undefined}
                onClick={() => focusCell(item.id)}
                className="flex h-[22px] min-w-0 items-center gap-1.5 rounded-xs text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span aria-hidden className={cn("h-4 w-0.5 shrink-0 rounded-[1px]", item.active ? "bg-lake" : "bg-border")} />
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    item.mono ? "type-mono" : "type-caption",
                    item.active ? "text-lake" : item.mono ? "text-ink-secondary" : "text-foreground",
                  )}
                >
                  {item.label}
                </span>
              </button>
            ))}
          </nav>
        ) : null}
        {panel ? (
          <NotebookSidePanel
            tab={panel}
            onTab={setPanel}
            onClose={() => setPanel(null)}
            notebookId={notebookId}
            variables={model.variables}
            ready={ready}
            packageEvents={model.packageEvents}
            overlay={narrow}
            outline={outline}
            onJump={focusCell}
          />
        ) : null}
      </div>

      {/* Frame 03 status bar: 28 high, padding 0 6, panel toggles, counts and runtime use, shortcuts. */}
      <div
        role="status"
        aria-label="Notebook status"
        className="flex h-7 shrink-0 items-center gap-1 border-t border-border bg-subtle px-1.5"
      >
        {onToggleFilePanel ? (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={filePanelOpen ? "Collapse file panel" : "Expand file panel"}
            aria-expanded={filePanelOpen}
            onClick={onToggleFilePanel}
          >
            <PanelLeft />
          </Button>
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={panel ? "Hide variables and packages" : "Show variables and packages"}
          aria-expanded={!!panel}
          onClick={() => setPanel((current) => (current ? null : "variables"))}
        >
          <PanelBottom />
        </Button>
        <span className="flex-1" />
        {/* Frame 03: separate Caption texts 4 px apart, then the keyboard button. */}
        <span className="flex min-w-0 items-center gap-1 truncate pr-[9px] type-caption text-muted-foreground tabular-nums">
          <span className="truncate">
            {codeCells} {codeCells === 1 ? "cell" : "cells"}
            {runningCount ? ` · ${runningCount} running` : ""}
          </span>
          {metrics ? (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0">CPU {Math.round(metrics.cpu)}%</span>
              <span aria-hidden>·</span>
              <span className="shrink-0">MEM {memoryLabel(metrics.used)}</span>
            </>
          ) : null}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts"
          onClick={() => setShortcutsOpen(true)}
        >
          <Keyboard />
        </Button>
      </div>
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
      <NotebookAstroSurface
        notebookId={notebookId}
        title={model.title}
        model={model}
        activeId={activeId}
        onPropose={(next) => {
          setProposal(next);
          focusCell(next.targetCellId);
        }}
        onFocusCell={focusCell}
        registerAsk={registerAsk}
      />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        limits={model.limits}
        onPanel={(tab) => {
          setSettingsOpen(false);
          setPanel(tab);
        }}
        onShortcuts={() => {
          setSettingsOpen(false);
          setShortcutsOpen(true);
        }}
      />
      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        destructive
        title={`Delete ${model.title}?`}
        desc="The notebook and its saved outputs are deleted, and its runtime stops. This cannot be undone."
        confirmText="Delete notebook"
        handleConfirm={() => {
          setDeleteOpen(false);
          void deleteNotebook();
        }}
      />
      {shareOpen ? (
        <ShareDialog space={model.space} onOpenChange={(open) => !open && setShareOpen(false)} />
      ) : null}
    </div>
  );
}

function ProposalReview({
  proposal,
  onCancel,
  onApply,
  onApplyAndRun,
}: {
  proposal: CellProposal;
  onCancel: () => void;
  onApply: () => void;
  onApplyAndRun: () => void;
}) {
  const label =
    proposal.mode === "replace"
      ? "Astro suggests changing this cell"
      : `Astro suggests a new ${proposal.kind === "sql" ? "SQL" : proposal.kind === "python" ? "Python" : "Markdown"} cell below`;
  return (
    <div className="my-2 flex flex-col gap-1">
      <p className="type-caption text-muted-foreground">
        {label}
        {proposal.title ? `: ${proposal.title}` : ""}
      </p>
      <RewriteReview
        rewrite={proposal.rewrite}
        onCancel={onCancel}
        onApply={onApply}
        onApplyAndRun={onApplyAndRun}
      />
    </div>
  );
}

/**
 * Python code that charts the nearest named SQL result above `index`: the
 * first text column against the first numeric one. Null when there is none.
 */
function chartSourceBefore(
  cells: NotebookCell[],
  runs: Record<string, CellRun>,
  index: number,
): string | null {
  for (let i = Math.min(index, cells.length) - 1; i >= 0; i -= 1) {
    const cell = cells[i];
    if (cell.kind !== "sql" || !cell.name) continue;
    const run = runs[cell.id];
    const table = run?.status === "succeeded" ? run.outputs.find((o) => o.type === "table") : undefined;
    if (!table || table.type !== "table") continue;
    const columns = table.table.schema;
    const x = columns.find((c) => columnKind(c.type) !== "number") ?? columns[0];
    const y = columns.find((c) => columnKind(c.type) === "number" && c !== x);
    if (!x || !y) continue;
    const quote = (name: string) => `'${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
    return `${cell.name}.df().plot.bar(x=${quote(x.name)}, y=${quote(y.name)})`;
  }
  return null;
}

/**
 * The row between cells (frames 03 and 03b): a line, Python, SQL and Markdown,
 * and a line. It shows on hover or focus over the 8 px gap and opens the
 * Insert cell menu, which also charts a result or asks Astro for a cell.
 */
function InsertBar({
  inFlow,
  onInsert,
  onAskAstro,
  disabled,
  role,
  chartSource,
}: {
  inFlow: boolean;
  onInsert: (kind: CellKind, source?: string) => void;
  onAskAstro: () => void;
  disabled: boolean;
  role: string;
  chartSource: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={cn("relative", inFlow ? "h-10" : "h-2")}>
      <div
        className={cn(
          "absolute inset-x-0 top-1/2 z-10 flex h-6 -translate-y-1/2 items-center gap-1.5 px-3 transition-opacity",
          inFlow || open ? "opacity-100" : "opacity-0 focus-within:opacity-100 hover:opacity-100",
        )}
      >
        <div className="h-px flex-1 bg-border" />
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              aria-label="Add a cell here"
              className="flex h-6 items-center gap-1.5 rounded-[7px] outline-none focus-visible:ring-2 focus-visible:ring-lake disabled:opacity-50 data-[state=open]:ring-2 data-[state=open]:ring-lake"
            >
              {(
                [
                  ["Python", Code],
                  ["SQL", Database],
                  ["Markdown", Type],
                ] as const
              ).map(([label, Icon]) => (
                <span
                  key={label}
                  className="flex h-[22px] items-center gap-1 rounded-[7px] pr-2 pl-1.5 type-caption-medium text-ink-secondary hover:bg-muted hover:text-foreground"
                >
                  <Icon className="size-4" />
                  {label}
                </span>
              ))}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center" sideOffset={6} className="w-[300px]">
            <DescribedItem
              icon={Code}
              label="Python"
              description="Code with lakespace.connect()"
              shortcut="P"
              onSelect={() => onInsert("python")}
            />
            <DescribedItem
              icon={Database}
              label="SQL"
              description={role ? `Query as ${role}, output as a table` : "Query your data, output as a table"}
              shortcut="S"
              onSelect={() => onInsert("sql")}
            />
            <DescribedItem
              icon={Type}
              label="Markdown"
              description="Headings, notes and links"
              shortcut="M"
              onSelect={() => onInsert("markdown")}
            />
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={!chartSource}
              onSelect={() => chartSource && onInsert("python", chartSource)}
            >
              <ChartColumn />
              Chart from a result
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onAskAstro}>
              <MessageSquare />
              Ask Astro to write a cell
              <DropdownMenuShortcut>⌘J</DropdownMenuShortcut>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="h-px flex-1 bg-border" />
      </div>
    </div>
  );
}

function SettingsDialog({
  open,
  onOpenChange,
  limits,
  onPanel,
  onShortcuts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  limits: RuntimeLimits | null;
  onPanel: (tab: SidePanelTab) => void;
  onShortcuts: () => void;
}) {
  const rows: Array<[string, string]> = limits
    ? [
        ["CPU", limits.cpu],
        ["Memory", limits.memory.replace("Gi", " GB").replace("Mi", " MB")],
        ["Stops after", `${Math.round(limits.idle_timeout_seconds / 60)} min without a run`],
        ["Longest cell run", `${Math.round(limits.cell_timeout_seconds / 60)} min`],
        ["Rows shown in a result", limits.preview_rows.toLocaleString("en-US")],
      ]
    : [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Notebook settings</DialogTitle>
          <DialogDescription>
            The runtime limits your administrator set, and the notebook&apos;s panels.
          </DialogDescription>
        </DialogHeader>
        {rows.length ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 type-body">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-foreground tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="type-body text-muted-foreground">Runtime limits are not available yet.</p>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => onPanel("variables")}>
            <Variable />
            Variables
          </Button>
          <Button size="sm" variant="secondary" onClick={() => onPanel("packages")}>
            <Boxes />
            Packages
          </Button>
          <Button size="sm" variant="secondary" onClick={() => onPanel("outline")}>
            <ListTree />
            Outline
          </Button>
          <Button size="sm" variant="ghost" onClick={onShortcuts}>
            <Keyboard />
            Keyboard shortcuts
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const SHORTCUTS: Array<[string, string]> = [
  ["Shift Enter", "Run the cell and select the next one"],
  ["Ctrl Enter", "Run the cell"],
  ["Alt Enter", "Run the cell and add one below"],
  ["Esc", "Stop editing; keys now act on cells"],
  ["Enter", "Edit the selected cell"],
  ["↑ ↓", "Select the cell above or below"],
  ["A / B", "Add a Python cell above / below"],
  ["P / S / M", "Make the cell Python / SQL / Markdown"],
  ["Alt ↑ ↓", "Move the cell up or down"],
  ["Ctrl Backspace", "Delete the cell (or D D)"],
  ["Shift Ctrl Enter", "Run all cells"],
  ["Ctrl Z", "Undo the last cell change"],
];

function ShortcutsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>On a Mac, Ctrl is ⌘</DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 type-body">
          {SHORTCUTS.map(([keys, label]) => (
            <div key={keys} className="contents">
              <dt className="flex gap-1">
                {keys.split(" ").map((key) => (
                  <kbd key={key} className="rounded-xs border border-border bg-muted px-1.5 type-mono">
                    {key}
                  </kbd>
                ))}
              </dt>
              <dd className="text-muted-foreground">{label}</dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}

const NO_DATABASE = "";

/**
 * The notebook's database: SQL cells and Python's `db` look up a table named
 * without a database there, after the runtime's own tables. It lists the
 * databases the active role sees, from the same list as the SQL editor.
 */
function DatabasePicker({
  value,
  disabled,
  onChange,
}: {
  value: string | null;
  disabled: boolean;
  onChange: (database: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const databases = useQuery<{ databases: Array<{ name: string }> }>({
    queryKey: ["object-databases"],
    queryFn: () => api.get<{ databases: Array<{ name: string }> }>("/objects/databases"),
    enabled: open,
  });
  const names = (databases.data?.databases ?? []).map((item) => item.name);
  if (value && databases.data && !names.includes(value)) names.unshift(value);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          aria-label={`Database: ${value ?? "None"}`}
          title="Tables named without a database are looked up here"
          className="hidden h-6 shrink-0 items-center gap-[5px] rounded-sm px-1.5 type-caption text-ink-secondary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 data-[state=open]:bg-muted @3xl/editor:flex"
        >
          <Database aria-hidden className="size-3 text-muted-foreground" />
          <span className="max-w-40 truncate">{value ?? "No database"}</span>
          <ChevronDown aria-hidden className="size-[11px] text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={6} className="max-h-80 w-60 overflow-y-auto">
        <DropdownMenuLabel className="type-caption font-normal text-muted-foreground">
          Look up tables without a database in
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={value ?? NO_DATABASE}
          onValueChange={(next) => onChange(next === NO_DATABASE ? null : next)}
        >
          {databases.isLoading ? (
            <DropdownMenuItem disabled>Loading databases…</DropdownMenuItem>
          ) : databases.isError ? (
            <DropdownMenuItem disabled>Databases could not be listed</DropdownMenuItem>
          ) : (
            names.map((name) => (
              <DropdownMenuRadioItem key={name} value={name}>
                <span className="truncate">{name}</span>
              </DropdownMenuRadioItem>
            ))
          )}
          <DropdownMenuSeparator />
          <DropdownMenuRadioItem value={NO_DATABASE}>No database</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
