/**
 * Sheet artifact editor (AR2, AR9–AR9c, AR10). Geometry follows
 * `studio_art.mjs` `arSheet` / `sheetGrid`: a 22 px column header, 24 px rows,
 * a 34 px row-number column, 1 px border/default lines and a 2 px frozen rule.
 * At full page width the columns stretch to fill (AR10).
 */
import {
  ArrowUpDown, Bold, ChartColumn, Columns3, Funnel, Hash, Italic, Percent, Plus, Redo2, Sigma, SquareFunction,
  Strikethrough, Undo2,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { DatasetQueryRequest } from "@/features/native-dataviz/contracts";
import { cn } from "@/lib/utils";
import type { ArtifactEditorProps, ArtifactCursor, ArtifactRegion } from "../../editor-contract";
import { AstroMark, DashedBox, LiveCursor, isAstro, toneOf, type Point } from "../shared/collab";
import { cellOf, useGovernedRows } from "../shared/governed";
import { EditorToolbar, ToolButton, ToolDivider, ToolSelect } from "../shared/toolbar";
import { CommentThread, NewComment } from "./comment-thread";
import { bindSheetMenu, type SheetMenuAction } from "./context-menu";
import { SheetTableView } from "./sheet-table-view";
import { pointer } from "../shared/patch";
import { useEdits } from "../shared/use-edits";
import {
  cellName, columnLetter, evaluateFormula, formatValue, formulaParts, FormulaError, inBox, parseCell, parseRange,
  cellPatches, fromTsv, pendingCells, rangeName, sheetBody, shiftBlocked, shiftTab, toTsv, type CellBox, type CellFormat, type SheetCell, type SheetRange,
  type SheetTab, type Value,
} from "./model";

const TOP = 22;
const RH = 24;
const ROW_HEAD = 34;

type Props = ArtifactEditorProps<"sheet">;

/** Reads one governed range and returns its values by cell name. */
function useRangeValues(range: SheetRange | undefined, binding: Props["revision"]["content"]["bindings"][number] | undefined) {
  const box = range ? parseRange(range.range) : null;
  const request = useMemo(() => (range && box ? {
    revision: range.query.revision,
    dimensions: range.query.dimensions,
    measures: range.query.measures,
    ...(range.query.sort ? { sort: range.query.sort } : {}),
    limit: box.r1 - box.r0 + 1,
  } as DatasetQueryRequest : null), [range, box?.r0, box?.r1]); // eslint-disable-line react-hooks/exhaustive-deps
  const query = useGovernedRows(binding, request);
  return useMemo(() => {
    const values = new Map<string, number | string | null>();
    if (!range || !box || !query.data) return { values, state: query.isError ? "error" as const : query.isPending ? "loading" as const : "ready" as const };
    const columns = query.data.columns;
    query.data.rows.forEach((row, j) => {
      range.fields.forEach((field, k) => {
        const index = columns.findIndex((column) => column.field_id === field || column.name === field);
        if (index >= 0) values.set(cellName(box.c0 + k, box.r0 + j), cellOf(row[index]));
      });
    });
    return { values, state: "ready" as const };
  }, [range, box, query.data, query.isError, query.isPending]);
}

/** Every governed range of the sheet; ranges are few, so one hook call per range slot. */
export function useSheetData(sheet: SheetTab | undefined, bindings: Props["revision"]["content"]["bindings"]) {
  const ranges = sheet?.ranges ?? [];
  const find = (range?: SheetRange) => bindings.find((b) => b.binding_id === range?.binding_id);
  const a = useRangeValues(ranges[0], find(ranges[0]));
  const b = useRangeValues(ranges[1], find(ranges[1]));
  const c = useRangeValues(ranges[2], find(ranges[2]));
  return useMemo(() => {
    const values = new Map([...a.values, ...b.values, ...c.values]);
    const formats = new Map<string, CellFormat>();
    for (const range of ranges) {
      const box = parseRange(range.range);
      if (!box || !range.formats) continue;
      for (let r = box.r0; r <= box.r1; r++) range.formats.forEach((f, k) => formats.set(cellName(box.c0 + k, r), f));
    }
    const state = [a, b, c].some((x) => x.state === "error") ? "error" : [a, b, c].some((x) => x.state === "loading") ? "loading" : "ready";
    return { values, formats, state };
  }, [a, b, c, ranges]);
}

export function SheetEditor(props: Props) {
  const { revision, layout, readOnly, changes, cursors, activity, region, following, onStopFollowing, onProposeChange, onSelectionChange, viewer } = props;
  const body = sheetBody(revision.content);
  const edits = useEdits("sheet", revision.content.body, onProposeChange);
  const [activeId, setActiveId] = useState(body.sheets[0]?.sheet_id ?? "");
  const sheet = body.sheets.find((s) => s.sheet_id === activeId) ?? body.sheets[0];
  const data = useSheetData(sheet, revision.content.bindings);
  const pending = useMemo(() => pendingCells(changes, body, sheet?.sheet_id ?? ""), [changes, revision, sheet?.sheet_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const tabIndex = body.sheets.findIndex((s) => s.sheet_id === sheet?.sheet_id);

  // ---- values ---------------------------------------------------------------
  const contentOf = useCallback((name: string): { cell: SheetCell | undefined; pending: boolean } => {
    const p = pending.cells.get(name);
    if (p) return { cell: p, pending: true };
    return { cell: sheet?.cells[name], pending: false };
  }, [pending, sheet]);

  const valueOf = useMemo(() => {
    const memo = new Map<string, Value>();
    const visiting = new Set<string>();
    const get = (col: number, row: number): Value => {
      const name = cellName(col, row);
      if (memo.has(name)) return memo.get(name)!;
      if (visiting.has(name)) return new FormulaError("#CYCLE!");
      visiting.add(name);
      const { cell } = contentOf(name);
      let v: Value;
      if (cell?.formula) v = evaluateFormula(cell.formula, get);
      else if (cell && cell.value !== undefined && cell.value !== null) v = cell.value;
      else v = data.values.get(name) ?? null;
      visiting.delete(name);
      memo.set(name, v);
      return v;
    };
    return get;
  }, [contentOf, data.values]);

  // ---- geometry -------------------------------------------------------------
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const natural = sheet?.columns ?? [];
  const naturalSum = natural.reduce((s, w) => s + w, 0);
  // At full page width the columns stretch to fill the page (AR10); beside the chat they keep their widths.
  const widths = layout === "page" && width > ROW_HEAD + naturalSum
    ? natural.map((w) => Math.floor((w * (width - ROW_HEAD)) / naturalSum)) : natural;
  const xs = useMemo(() => {
    const out = [ROW_HEAD];
    for (const w of widths) out.push(out[out.length - 1] + w);
    return out;
  }, [widths]);
  const colX = (c: number) => xs[Math.min(c, xs.length - 1)];
  const colW = (c: number) => widths[c] ?? 0;
  const rowY = (r: number) => TOP + r * RH;
  const rows = sheet?.row_count ?? 0;
  const gridW = Math.max(width, xs[xs.length - 1]);
  const gridH = TOP + rows * RH;
  const boxRect = (box: CellBox) => ({ x: colX(box.c0), y: rowY(box.r0), w: colX(box.c1 + 1) - colX(box.c0), h: (box.r1 - box.r0 + 1) * RH });
  const hit = (x: number, y: number) => {
    let col = xs.findIndex((edge, i) => i < xs.length - 1 && x >= edge && x < xs[i + 1]);
    if (col < 0) col = x < ROW_HEAD ? 0 : widths.length - 1;
    const row = Math.min(rows - 1, Math.max(0, Math.floor((y - TOP) / RH)));
    return { col, row };
  };

  // ---- selection and marking ------------------------------------------------
  const [active, setActive] = useState<{ col: number; row: number } | null>(null);
  const [selection, setSelection] = useState<CellBox | null>(null);
  const [drag, setDrag] = useState<{ start: { col: number; row: number }; box: CellBox; at: Point } | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ name: string; text: string } | null>(null);

  const regionFor = useCallback((box: CellBox): ArtifactRegion => {
    const r = boxRect(box);
    const n = (box.c1 - box.c0 + 1) * (box.r1 - box.r0 + 1);
    return { anchor: { type: "cells", sheet: sheet?.sheet_id ?? "", range: rangeName(box) }, label: rangeName(box),
      detail: n > 1 ? `${n} cells` : null, icon: "table", rect: { x: r.x, y: r.y, width: r.w, height: r.h } };
  }, [sheet?.sheet_id, xs]); // eslint-disable-line react-hooks/exhaustive-deps

  const summary = useCallback((box: CellBox) => {
    const name = rangeName(box);
    const values: Value[] = [];
    for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) values.push(valueOf(c, r));
    const nums = values.filter((v): v is number => typeof v === "number");
    if (box.c0 === box.c1 && box.r0 === box.r1) {
      const f = contentOf(name).cell?.format ?? data.formats.get(name);
      const v = formatValue(values[0], f, body.decimals);
      return v ? `${name} · ${v}` : name;
    }
    const percent = (contentOf(cellName(box.c0, box.r0)).cell?.format ?? data.formats.get(cellName(box.c0, box.r0))) === "percent";
    if (percent && box.c0 === box.c1) {
      const avg = nums.length ? nums.reduce((s, v) => s + v, 0) / nums.length : 0;
      return `${name} · Average ${(avg * 100).toFixed(body.decimals)}% · Count ${nums.length}`;
    }
    const sum = nums.reduce((s, v) => s + v, 0);
    return `${name} · ${values.length} cells · Sum ${sum.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  }, [valueOf, contentOf, data.formats, body.decimals]);

  useEffect(() => {
    if (!selection) { onSelectionChange(null); return; }
    onSelectionChange({ region: regionFor(selection), summary: summary(selection).split(" · ").slice(1).join(" · ") || null });
  }, [selection, regionFor, summary, onSelectionChange]);

  const local = (event: { clientX: number; clientY: number }): Point => {
    const el = scrollRef.current!;
    const r = el.getBoundingClientRect();
    return [event.clientX - r.left + el.scrollLeft, event.clientY - r.top + el.scrollTop];
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    onStopFollowing();
    const [x, y] = local(event);
    if (y < TOP || x < ROW_HEAD) return;
    const at = hit(x, y);
    if (event.shiftKey && active) {
      setSelection({ c0: Math.min(active.col, at.col), r0: Math.min(active.row, at.row), c1: Math.max(active.col, at.col), r1: Math.max(active.row, at.row) });
      return;
    }
    setEditing(null);
    setActive(at);
    setSelection({ c0: at.col, r0: at.row, c1: at.col, r1: at.row });
    setDrag({ start: at, box: { c0: at.col, r0: at.row, c1: at.col, r1: at.row }, at: [x, y] });
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const [x, y] = local(event);
    if (!drag) {
      const at = y >= TOP && x >= ROW_HEAD ? hit(x, y) : null;
      setHover(at ? cellName(at.col, at.row) : null);
      return;
    }
    const at = hit(x, y);
    const box = { c0: Math.min(drag.start.col, at.col), r0: Math.min(drag.start.row, at.row), c1: Math.max(drag.start.col, at.col), r1: Math.max(drag.start.row, at.row) };
    setDrag({ ...drag, box, at: [x, y] });
    setSelection(box);
    if (box.c0 !== box.c1 || box.r0 !== box.r1) region.mark(regionFor(box), { final: false });
  };
  const onPointerUp = () => {
    if (!drag) return;
    const { box } = drag;
    setDrag(null);
    // Releasing a dragged area asks Astro about it; a single cell is only a selection.
    if (box.c0 !== box.c1 || box.r0 !== box.r1) region.mark(regionFor(box), { final: true });
  };

  // ---- editing --------------------------------------------------------------
  const commit = async (name: string, text: string) => {
    setEditing(null);
    const trimmed = text.trim();
    const cell: SheetCell = trimmed.startsWith("=") ? { formula: trimmed }
      : trimmed !== "" && Number.isFinite(Number(trimmed.replace(/,/g, ""))) ? { value: Number(trimmed.replace(/,/g, "")) }
        : { value: trimmed || null };
    const prev = sheet?.cells[name];
    const next: SheetCell = { ...prev, ...cell };
    if (!cell.formula) delete next.formula;
    await edits.edit(cellPatches(body, sheet!.sheet_id, { [name]: next }), name, `Edited ${name}`);
  };
  const applyToSelection = (patch: Partial<SheetCell>, summaryText: string) => {
    const selection = scope();
    if (!selection || readOnly || !sheet) return;
    const cells: Record<string, SheetCell> = {};
    for (let r = selection.r0; r <= selection.r1; r++) for (let c = selection.c0; c <= selection.c1; c++) {
      const name = cellName(c, r);
      cells[name] = { ...sheet.cells[name], ...patch };
    }
    void edits.edit(cellPatches(body, sheet.sheet_id, cells), rangeName(selection), summaryText);
  };
  const toggle = (key: "bold" | "italic" | "strike", label: string) => {
    const selection = scope();
    if (!selection || !sheet) return;
    const first = sheet.cells[cellName(selection.c0, selection.r0)];
    applyToSelection({ [key]: !first?.[key] }, `${label} ${rangeName(selection)}`);
  };
  const sortSelection = () => {
    const selection = scope();
    const active = selection ? { col: selection.c0, row: selection.r0 } : null;
    if (!selection || !sheet || !active) return;
    // A block that comes from data is sorted by its query, so the rows stay governed; typed rows are reordered.
    const k = sheet.ranges.findIndex((r) => { const b = parseRange(r.range); return b && inBox(b, active.col, active.row); });
    if (k >= 0) {
      const range = sheet.ranges[k];
      const field = range.fields[active.col - parseRange(range.range)!.c0];
      const current = range.query.sort?.[0];
      const direction = current?.column === field && current.direction === "asc" ? "desc" : "asc";
      void edits.edit([{ op: "set", path: pointer("sheets", tabIndex, "ranges", k, "query", "sort"), value: [{ column: field, direction }] }], range.range, `Sorted by ${columnLetter(active.col)}`);
      return;
    }
    const rowsOf = Array.from({ length: selection.r1 - selection.r0 + 1 }, (_, j) => selection.r0 + j);
    const sorted = [...rowsOf].sort((a, b) => {
      const va = valueOf(active.col, a), vb = valueOf(active.col, b);
      return typeof va === "number" && typeof vb === "number" ? va - vb : String(va ?? "").localeCompare(String(vb ?? ""));
    });
    const cells: Record<string, SheetCell | null> = {};
    sorted.forEach((from, j) => { for (let c = selection.c0; c <= selection.c1; c++) cells[cellName(c, rowsOf[j])] = sheet.cells[cellName(c, from)] ?? null; });
    void edits.edit(cellPatches(body, sheet.sheet_id, cells), rangeName(selection), `Sorted ${rangeName(selection)}`);
  };
  const sumBelow = () => {
    const selection = scope();
    if (!selection || !sheet) return;
    const row = selection.r1 + 1;
    const cells: Record<string, SheetCell> = {};
    for (let c = selection.c0; c <= selection.c1; c++) cells[cellName(c, row)] = { formula: `=SUM(${cellName(c, selection.r0)}:${cellName(c, selection.r1)})` };
    void edits.edit(cellPatches(body, sheet.sheet_id, cells), `${cellName(selection.c0, row)}:${cellName(selection.c1, row)}`, "Added totals");
  };

  // ---- right-click menu (AR9c) --------------------------------------------
  const rootRef = useRef<HTMLDivElement>(null);
  const [composing, setComposing] = useState<{ cell: string; range: string } | null>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  const textOf = (c: number, r: number) => {
    const name = cellName(c, r);
    return formatValue(valueOf(c, r), contentOf(name).cell?.format ?? data.formats.get(name), body.decimals);
  };
  const clearBox = (box: CellBox, summaryText: string) => {
    if (!sheet) return;
    const cells: Record<string, SheetCell | null> = {};
    for (let r = box.r0; r <= box.r1; r++) for (let c = box.c0; c <= box.c1; c++) if (sheet.cells[cellName(c, r)]) cells[cellName(c, r)] = null;
    if (Object.keys(cells).length) void edits.edit(cellPatches(body, sheet.sheet_id, cells), rangeName(box), summaryText);
  };
  const shiftRows = (shift: Parameters<typeof shiftTab>[1], anchor: string, summaryText: string) => {
    if (!sheet || shiftBlocked(sheet, shift)) return;
    void edits.edit([{ op: "set", path: pointer("sheets", tabIndex), value: shiftTab(sheet, shift) }], anchor, summaryText);
  };
  const runMenu = (action: SheetMenuAction, box: CellBox) => {
    setMenuError(null);
    const name = rangeName(box);
    const copy = () => navigator.clipboard.writeText(toTsv(box, textOf)).catch(() => { setMenuError("The cells could not be copied. Allow clipboard access and try again."); throw new Error("clipboard"); });
    const rows = box.r1 - box.r0 + 1, cols = box.c1 - box.c0 + 1;
    switch (action) {
      case "copy": void copy().catch(() => undefined); break;
      case "cut": void copy().then(() => clearBox(box, `Cut ${name}`), () => undefined); break;
      case "paste":
        void navigator.clipboard.readText().then((text) => {
          if (!sheet || !text) return;
          const cells = fromTsv(text, { col: box.c0, row: box.r0 });
          const refs = Object.keys(cells).map((n) => parseCell(n)!);
          const end = { c0: box.c0, r0: box.r0, c1: Math.max(...refs.map((r) => r.col)), r1: Math.max(...refs.map((r) => r.row)) };
          void edits.edit(cellPatches(body, sheet.sheet_id, cells), rangeName(end), `Pasted into ${rangeName(end)}`);
        }, () => setMenuError("Nothing could be pasted. Allow clipboard access and try again."));
        break;
      case "insert-rows": shiftRows({ axis: "row", at: box.r0, count: rows }, name, `Inserted ${rows === 1 ? "a row" : `${rows} rows`} above row ${box.r0 + 1}`); break;
      case "insert-columns": shiftRows({ axis: "col", at: box.c0, count: cols }, name, `Inserted ${cols === 1 ? "a column" : `${cols} columns`} left of ${columnLetter(box.c0)}`); break;
      case "delete-rows": shiftRows({ axis: "row", at: box.r0, count: -rows }, name, rows === 1 ? `Deleted row ${box.r0 + 1}` : `Deleted rows ${box.r0 + 1}–${box.r1 + 1}`); break;
      case "clear": clearBox(box, `Cleared ${name}`); break;
      case "comment": setComposing({ cell: cellName(box.c0, box.r0), range: name }); break;
      case "format": rootRef.current?.querySelector<HTMLElement>('[aria-label="Format as percent"]')?.focus(); break;
      case "chart": region.ask(regionFor(box)); break;
    }
  };
  const menuRef = useRef(runMenu);
  menuRef.current = runMenu;
  useEffect(() => {
    if (!sheet) return;
    return bindSheetMenu({ sheetId: sheet.sheet_id, readOnly, blocked: (shift) => shiftBlocked(sheet, shift), run: (action, box) => menuRef.current(action, box) });
  }, [sheet, readOnly]);

  // ---- Astro and people -----------------------------------------------------
  const trails = useRef(new Map<string, Point[]>());
  const last = useRef(new Map<string, Point>());
  const resolved = useMemo(() => cursors.map((cursor, i) => {
    const key = `${cursor.actor.type === "astro" ? "astro" : cursor.actor.person.principal}:${cursor.shape}:${i}`;
    let box: CellBox | null = null;
    let point: Point | null = null;
    if (cursor.anchor.type === "cells" && (cursor.anchor.sheet === sheet?.sheet_id || !cursor.anchor.sheet)) box = parseRange(cursor.anchor.range);
    if (cursor.anchor.type === "area") point = [cursor.anchor.x, cursor.anchor.y];
    if (box && (cursor.shape === "pointer" || isAstro(cursor))) {
      const r = boxRect(box);
      point = [r.x + r.w - 4, r.y + 12];
    }
    return { cursor, key, box, point };
  }), [cursors, sheet?.sheet_id, xs]); // eslint-disable-line react-hooks/exhaustive-deps
  // Keep each moving cursor's last two positions for the trail (AR0 §2).
  for (const { key, point } of resolved) {
    if (!point) continue;
    const prev = last.current.get(key);
    if (prev && (prev[0] !== point[0] || prev[1] !== point[1])) {
      trails.current.set(key, [...(trails.current.get(key) ?? []), prev].slice(-2));
    }
    last.current.set(key, point);
  }

  const astroCell = resolved.find((r) => isAstro(r.cursor) && r.box)?.box ?? null;
  useEffect(() => {
    if (!following || !astroCell || !scrollRef.current) return;
    const el = scrollRef.current;
    const r = boxRect(astroCell);
    if (r.y < el.scrollTop + TOP || r.y + r.h > el.scrollTop + el.clientHeight) el.scrollTo({ top: Math.max(0, r.y - el.clientHeight / 2) });
  }, [following, astroCell?.r0, astroCell?.c0]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- what to highlight in the headers -------------------------------------
  const regionBox = region.region?.anchor.type === "cells" ? parseRange(region.region.anchor.range) : null;
  const markBox = drag && (drag.box.c0 !== drag.box.c1 || drag.box.r0 !== drag.box.r1) ? drag.box : regionBox;
  const headBox = markBox ?? (activity?.state === "working" ? astroCell : null);

  const focusedBox = useMemo(() => {
    const change = changes.find((c) => c.change_id === props.focusedChange);
    return change?.anchor.type === "cells" ? parseRange(change.anchor.range) : null;
  }, [changes, props.focusedChange]);

  const rule = (name: string, text: string) => {
    for (const r of sheet?.rules ?? []) if (inBox(parseRange(r.range), parseCell(name)!.col, parseCell(name)!.row) && r.equals === text) return r.tone;
    return null;
  };

  const activeName = active ? cellName(active.col, active.row) : null;
  const shownName = activeName ?? (astroCell ? cellName(astroCell.c0, astroCell.r0) : null);
  const shown = shownName ? contentOf(shownName) : null;
  /** What the toolbar acts on: the selection, or the cell shown in the formula bar. */
  function scope(): CellBox | null {
    if (selection) return selection;
    const ref = shownName ? parseCell(shownName) : null;
    return ref ? { c0: ref.col, r0: ref.row, c1: ref.col, r1: ref.row } : null;
  }
  const pendingFormula = shown?.pending && shown.cell?.formula;
  // With nothing selected, the status bar sums up the cells of the change under review.
  const reviewed = useMemo(() => {
    const change = changes.find((c) => c.change_id === props.focusedChange) ?? changes.find((c) => c.status === "pending");
    const names = change ? [...pending.cells.keys()].filter((n) => pending.targets.some((t) => t.change === change && inBox(t.box, parseCell(n)!.col, parseCell(n)!.row))) : [];
    if (!names.length) return null;
    const refs = names.map((n) => parseCell(n)!);
    return { c0: Math.min(...refs.map((r) => r.col)), r0: Math.min(...refs.map((r) => r.row)), c1: Math.max(...refs.map((r) => r.col)), r1: Math.max(...refs.map((r) => r.row)) };
  }, [changes, props.focusedChange, pending]);
  const statusText = drag ? summary(drag.box) : selection ? summary(selection) : reviewed ? summary(reviewed) : null;

  const openThread = useMemo(() => {
    const open = (sheet?.comments ?? []).filter((c) => !c.resolved);
    if (activeName) return open.find((c) => c.cell === activeName) ?? null;
    const recent = open.filter((c) => Date.now() - Date.parse(c.replies[c.replies.length - 1]?.created_at ?? c.created_at) < 10 * 60_000);
    return recent[recent.length - 1] ?? null;
  }, [sheet?.comments, activeName]);
  const [closedThreads, setClosedThreads] = useState<Set<string>>(new Set());

  if (!sheet) return <div className="flex flex-1 items-center justify-center type-body text-muted-foreground">This sheet has no tabs.</div>;

  // ---- render ---------------------------------------------------------------
  const cellsOut: React.ReactNode[] = [];
  for (let r = 0; r < rows; r++) {
    const header = sheet.header_rows.includes(r + 1);
    const total = sheet.total_rows.includes(r + 1);
    for (let c = 0; c < widths.length; c++) {
      const name = cellName(c, r);
      if (editing?.name === name) continue;
      const { cell, pending: isPending } = contentOf(name);
      const value = valueOf(c, r);
      const format = cell?.format ?? data.formats.get(name);
      const text = formatValue(value, format, body.decimals);
      if (!text) continue;
      const numeric = typeof value === "number";
      const caption = header || total;
      const tone = !isPending && typeof value === "string" ? rule(name, value) : null;
      cellsOut.push(
        <div key={name} data-cell={name}
          className={cn("pointer-events-none absolute truncate whitespace-nowrap",
            caption ? "type-caption-medium" : numeric ? "type-figure-small" : "type-body",
            numeric && "text-right",
            header ? "text-ink-secondary" : isPending ? "text-lake-strong" : tone === "danger" ? "text-status-danger" : tone === "success" ? "text-status-success" : tone === "warning" ? "text-status-warning" : "text-foreground",
            cell?.bold && "font-medium", cell?.italic && "italic", cell?.strike && "line-through")}
          style={{ left: colX(c) + 6, top: rowY(r) + (caption ? 5 : 3), width: colW(c) - 12 }}>
          {text}
        </div>,
      );
    }
  }

  const hoverCell = hover && !drag ? contentOf(hover) : null;
  const hoverRef = hover ? parseCell(hover) : null;
  const peopleSelections = resolved.filter((r) => !isAstro(r.cursor) && r.cursor.shape === "selection" && r.box);
  const tooltipFor = hoverCell?.cell?.formula && hoverRef ? { name: hover!, formula: hoverCell.cell.formula, ref: hoverRef } : null;

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col" data-artifact-editor="sheet">
      {!readOnly && (
        <EditorToolbar right={layout === "page" ? <span className="type-caption text-muted-foreground">Saved</span> : undefined}>
          <ToolButton icon={Undo2} label="Undo" onClick={() => void edits.undo()} />
          <ToolButton icon={Redo2} label="Redo" onClick={() => void edits.redo()} />
          <ToolDivider />
          <ToolSelect label="Unit" value={body.unit || "None"} options={["Rp million", "Rp billion", "Rp", "None"].map((v) => ({ value: v, label: v }))}
            onChange={(unit) => void edits.edit([{ op: "set", path: "/unit", value: unit === "None" ? "" : unit }], null, `Unit ${unit}`)} />
          <ToolDivider />
          <ToolButton icon={Percent} label="Format as percent" onClick={() => applyToSelection({ format: "percent" }, "Formatted as percent")} />
          <ToolButton icon={Hash} label="Format as number" onClick={() => applyToSelection({ format: "number" }, "Formatted as number")} />
          <ToolSelect label="Decimals" value={(0).toFixed(body.decimals)} options={[0, 1, 2].map((d) => ({ value: (0).toFixed(d), label: (0).toFixed(d) }))}
            onChange={(d) => void edits.edit([{ op: "set", path: "/decimals", value: d.length > 1 ? d.length - 2 : 0 }], null, "Decimals")} />
          <ToolDivider />
          <ToolButton icon={Bold} label="Bold" onClick={() => toggle("bold", "Bold")} />
          <ToolButton icon={Italic} label="Italic" onClick={() => toggle("italic", "Italic")} />
          <ToolButton icon={Strikethrough} label="Strikethrough" onClick={() => toggle("strike", "Strikethrough")} />
          <ToolDivider />
          <ToolButton icon={Funnel} label="Ask Astro to filter this range" onClick={() => { const box = scope(); if (box) region.ask(regionFor(box)); }} />
          <ToolButton icon={ArrowUpDown} label="Sort the selection" onClick={sortSelection} />
          <ToolButton icon={Columns3} label="Freeze up to this column"
            onClick={() => { const box = scope(); if (box) void edits.edit([{ op: "set", path: pointer("sheets", tabIndex, "frozen_columns"), value: sheet.frozen_columns === box.c0 + 1 ? 0 : box.c0 + 1 }], null, "Froze columns"); }} />
          <ToolDivider />
          <ToolButton icon={ChartColumn} label="Chart this range" onClick={() => { const box = scope(); if (box) region.ask(regionFor(box)); }} />
          <ToolButton icon={Sigma} label="Add totals below" onClick={sumBelow} />
        </EditorToolbar>
      )}

      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2.5">
        <div className={cn("flex h-[22px] shrink-0 items-center rounded-[5px] border border-border px-2 type-mono text-foreground", pendingFormula ? "w-14" : "w-16")}>
          {shownName ?? ""}
        </div>
        <SquareFunction aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        {pendingFormula ? (
          <>
            <div className="flex min-w-0 flex-1 items-center type-mono text-foreground"><FormulaText formula={shown!.cell!.formula!} /></div>
            <span className="flex shrink-0 items-center gap-1 type-caption text-lake"><AstroMark size={14} />Written by Astro · pending</span>
          </>
        ) : (
          <input aria-label="Cell content" readOnly={readOnly || !activeName}
            className="min-w-0 flex-1 bg-transparent type-body text-foreground outline-none"
            value={editing && editing.name === activeName ? editing.text : (shown?.cell?.formula ?? (shownName ? formatValue(valueOf(parseCell(shownName)!.col, parseCell(shownName)!.row), undefined, body.decimals) : ""))}
            onChange={(e) => activeName && setEditing({ name: activeName, text: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Enter" && editing) void commit(editing.name, editing.text); if (e.key === "Escape") setEditing(null); }} />
        )}
      </div>

      <div ref={scrollRef} role="grid" aria-label={`${sheet.name}, ${rows} rows`} aria-busy={data.state === "loading"} tabIndex={0}
        className="relative min-h-0 flex-1 overflow-auto bg-surface outline-none select-none"
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerLeave={() => setHover(null)}
        onWheel={onStopFollowing}
        onDoubleClick={() => !readOnly && activeName && setEditing({ name: activeName, text: contentOf(activeName).cell?.formula ?? String(valueOf(active!.col, active!.row) ?? "") })}
        onKeyDown={(e) => {
          if (readOnly || !active) return;
          if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); setEditing({ name: activeName!, text: contentOf(activeName!).cell?.formula ?? String(valueOf(active.col, active.row) ?? "") }); return; }
          const move = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
          if (move) {
            e.preventDefault();
            const next = { col: Math.max(0, Math.min(widths.length - 1, active.col + move[0])), row: Math.max(0, Math.min(rows - 1, active.row + move[1])) };
            setActive(next);
            setSelection({ c0: next.col, r0: next.row, c1: next.col, r1: next.row });
          } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) setEditing({ name: activeName!, text: e.key });
        }}>
        <div className="relative" style={{ width: gridW, height: Math.max(gridH, 1) }}>
          {/* Header strip, header and total bands, row-number column */}
          <div className="absolute top-0 left-0 bg-subtle" style={{ width: gridW, height: TOP }} />
          {widths.map((w, c) => (
            <div key={c} className={cn("absolute flex justify-center pt-1 type-caption", inBox(headBox, c, headBox?.r0 ?? -1) || (headBox && c >= headBox.c0 && c <= headBox.c1) ? "bg-lake-subtle text-lake-strong" : "text-muted-foreground")}
              style={{ left: colX(c), top: 0, width: w, height: TOP }}>{columnLetter(c)}</div>
          ))}
          {Array.from({ length: rows }, (_, r) => {
            const band = sheet.header_rows.includes(r + 1) || sheet.total_rows.includes(r + 1);
            const on = !!headBox && r >= headBox.r0 && r <= headBox.r1;
            return (
              <div key={r}>
                {band && <div className="absolute left-0 bg-subtle" style={{ top: rowY(r), width: gridW, height: RH }} />}
                <div className={cn("absolute left-0 pt-[5px] pr-1.5 text-right type-caption", on ? "bg-lake-subtle text-lake-strong" : "bg-subtle text-muted-foreground")}
                  style={{ top: rowY(r), width: ROW_HEAD, height: RH }}><span className="inline-block w-7 pr-0">{r + 1}</span></div>
              </div>
            );
          })}
          {cellsOut}
          {/* Grid lines */}
          {Array.from({ length: rows + 1 }, (_, i) => <div key={`h${i}`} className="pointer-events-none absolute left-0 h-px bg-border" style={{ top: TOP + i * RH, width: gridW }} />)}
          {xs.map((x, i) => <div key={`v${i}`} className="pointer-events-none absolute top-0 w-px bg-border" style={{ left: x, height: gridH }} />)}
          <div aria-hidden className="pointer-events-none absolute left-0 h-0.5 bg-input" style={{ top: TOP + RH - 1, width: gridW }} />
          {!!sheet.frozen_columns && <div aria-hidden className="pointer-events-none absolute top-0 w-0.5 bg-input" style={{ left: colX(sheet.frozen_columns) - 1, height: gridH }} />}

          {/* Astro's pending cells: a 5 % lake tint where written, a dashed outline over the whole target */}
          {[...pending.cells.keys()].map((name) => {
            const ref = parseCell(name);
            if (!ref) return null;
            return <div key={`p${name}`} aria-hidden className="pointer-events-none absolute bg-lake/5" style={{ left: colX(ref.col), top: rowY(ref.row), width: colW(ref.col), height: RH }} />;
          })}
          {pending.targets.filter((t) => activity?.state === "working" && !!astroCell && inBox(t.box, astroCell.c0, astroCell.r0)).map(({ box, change }) => {
            const r = boxRect(box);
            return <DashedBox key={change.change_id + rangeName(box)} x={r.x + 1} y={r.y + 1} width={r.w - 2} height={r.h - 2} dash={[4, 3]} />;
          })}
          {focusedBox && (() => { const r = boxRect(focusedBox); return <div aria-hidden className="pointer-events-none absolute border-2 border-lake" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />; })()}

          {/* Own selection: the active cell with a lake edge and a 5 % tint */}
          {active && !drag && !regionBox && (() => {
            const r = boxRect({ c0: active.col, r0: active.row, c1: active.col, r1: active.row });
            return <div aria-hidden className={cn("pointer-events-none absolute border-2 border-lake", !readOnly && "bg-lake/5")} style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />;
          })()}
          {selection && !drag && !regionBox && (selection.c0 !== selection.c1 || selection.r0 !== selection.r1) && (() => {
            const r = boxRect(selection);
            return <div aria-hidden className="pointer-events-none absolute border border-lake bg-lake/8" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />;
          })()}

          {/* Marquee while dragging: dashed lake box, the size readout and the hint (AR9) */}
          {drag && (drag.box.c0 !== drag.box.c1 || drag.box.r0 !== drag.box.r1) && (() => {
            const r = boxRect(drag.box);
            const cols = drag.box.c1 - drag.box.c0 + 1, rws = drag.box.r1 - drag.box.r0 + 1;
            return (
              <>
                <DashedBox x={r.x} y={r.y} width={r.w} height={r.h} dash={[5, 4]} strokeWidth={1.5} fillClass="fill-lake/6" />
                <span className="pointer-events-none absolute z-10 inline-flex h-5 items-center rounded-[5px] bg-ink px-1.5 type-mono whitespace-nowrap text-[var(--text-inverse)]"
                  style={{ left: r.x + r.w + 14, top: r.y + r.h + 14 }}>{`${rangeName(drag.box)} · ${cols} × ${rws} cells`}</span>
                <span className="pointer-events-none absolute z-10 inline-flex h-6 items-center gap-[5px] rounded-[6px] border border-border bg-surface px-2 type-caption whitespace-nowrap text-ink-secondary"
                  style={{ left: r.x + r.w + 14, top: r.y + r.h + 40 }}>
                  <SparkleIcon />Release to ask Astro about this area
                </span>
              </>
            );
          })()}

          {/* People's selections and cursors, then Astro's */}
          {peopleSelections.map(({ cursor, box, key }) => {
            const r = boxRect(box!);
            return <div key={key} aria-hidden className={cn("pointer-events-none absolute border-2", toneOf(cursor.actor, cursor.tone).border)} style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />;
          })}
          {resolved.filter((r) => isAstro(r.cursor) && r.box).map(({ cursor, box, key }) => {
            const r = boxRect(box!);
            return (
              <div key={`${key}-box`}>
                <div aria-hidden className="pointer-events-none absolute border-2 border-lake" style={{ left: r.x, top: r.y, width: r.w, height: r.h }} />
                <div aria-hidden className="pointer-events-none absolute size-1.5 bg-lake" style={{ left: r.x + r.w - 4, top: r.y + r.h - 4 }} />
                <span className="sr-only">{cursor.label}</span>
              </div>
            );
          })}
          {tooltipFor && <FormulaTip formula={tooltipFor.formula} x={colX(tooltipFor.ref.col)} y={rowY(tooltipFor.ref.row) - RH + 1} />}
          {resolved.filter((r) => r.point && (isAstro(r.cursor) || r.cursor.shape === "pointer")).map(({ cursor, key, point }) => (
            <LiveCursor key={key} at={point!} tone={toneOf(cursor.actor, cursor.tone)} label={cursor.label} astro={isAstro(cursor)} trail={trails.current.get(key)} />
          ))}
          {openThread && !closedThreads.has(openThread.comment_id) && (() => {
            const ref = parseCell(openThread.cell);
            const top = ref ? Math.max(8, rowY(ref.row) - RH * 3.5) : 8;
            return (
              <CommentThread thread={openThread} readOnly={readOnly} style={{ left: Math.max(8, (width || gridW) - 242), top }}
                onResolve={() => { setClosedThreads(new Set([...closedThreads, openThread.comment_id])); void edits.edit([{ op: "set", path: pointer("sheets", tabIndex, "comments", sheet.comments.indexOf(openThread), "resolved"), value: true }], openThread.cell, `Resolved the comment on ${openThread.cell}`); }}
                onReply={async (text) => (await edits.edit([{ op: "insert", path: pointer("sheets", tabIndex, "comments", sheet.comments.indexOf(openThread), "replies", "-"), value: { author: viewer, created_at: new Date().toISOString(), body: text } }], openThread.cell, `Replied on ${openThread.cell}`))!} />
            );
          })()}
          {composing && (() => {
            const ref = parseCell(composing.cell)!;
            return (
              <NewComment range={composing.range} style={{ left: Math.max(8, (width || gridW) - 242), top: Math.max(8, rowY(ref.row) - RH) }}
                onCancel={() => setComposing(null)}
                onSubmit={async (text) => {
                  const note = { comment_id: crypto.randomUUID(), cell: composing.cell, author: viewer, created_at: new Date().toISOString(), body: text, replies: [], resolved: false };
                  const result = (await edits.edit([sheet.comments.length
                    ? { op: "insert", path: pointer("sheets", tabIndex, "comments", "-"), value: note }
                    : { op: "set", path: pointer("sheets", tabIndex, "comments"), value: [note] }], composing.range, `Commented on ${composing.range}`))!;
                  if (result.status === "applied") setComposing(null);
                  return result;
                }} />
            );
          })()}
          {editing && active && (() => {
            const r = boxRect({ c0: active.col, r0: active.row, c1: active.col, r1: active.row });
            return <input autoFocus aria-label={`Edit ${editing.name}`} value={editing.text}
              className="absolute z-20 border-2 border-lake bg-surface px-1 type-body text-foreground outline-none"
              style={{ left: r.x, top: r.y, width: Math.max(r.w, 120), height: r.h }}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void commit(editing.name, editing.text); if (e.key === "Escape") setEditing(null); }}
              onBlur={() => editing && void commit(editing.name, editing.text)} />;
          })()}
        </div>
        {menuError && (
          <p role="alert" className="absolute right-3 bottom-3 rounded-md bg-status-danger-bg px-2.5 py-1.5 type-caption text-status-danger">{menuError}</p>
        )}
        {data.state === "error" && (
          <p role="alert" className="absolute right-3 bottom-3 rounded-md bg-status-danger-bg px-2.5 py-1.5 type-caption text-status-danger">
            Some values could not be read with your role. Cells that come from data stay empty.
          </p>
        )}
      </div>

      <div className="flex h-[30px] shrink-0 items-center gap-0.5 border-t border-border bg-subtle px-2">
        <ToolButton icon={Plus} label="Add a sheet" disabled={readOnly}
          onClick={() => void edits.edit([{ op: "insert", path: "/sheets/-", value: { sheet_id: crypto.randomUUID(), name: `Sheet ${body.sheets.length + 1}`, columns: Array(10).fill(92), row_count: 40, header_rows: [], total_rows: [], cells: {}, ranges: [], rules: [], comments: [] } }], null, "Added a sheet")} />
        <div role="tablist" aria-label="Sheets" className="flex items-center gap-0.5">
          {body.sheets.map((s) => {
            const on = s.sheet_id === sheet.sheet_id;
            return (
              <button key={s.sheet_id} type="button" role="tab" aria-selected={on} onClick={() => { setActiveId(s.sheet_id); setActive(null); setSelection(null); }}
                className={cn("inline-flex h-6 items-center rounded-[6px] px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  on ? "border border-border bg-surface type-caption-medium text-foreground" : "type-caption text-ink-secondary hover:text-foreground")}>
                {s.name}
              </button>
            );
          })}
        </div>
        <span className="min-w-0 flex-1" />
        {statusText && <span className="truncate type-caption text-muted-foreground tabular-nums" aria-live="polite">{statusText}</span>}
      </div>
    </div>
  );
}

function SparkleIcon() {
  return <svg aria-hidden viewBox="0 0 24 24" className="size-[11px] shrink-0 fill-none stroke-lake" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
    <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
  </svg>;
}

/** A pending formula in the formula bar: functions as keywords, references in alternating lake and amber. */
function FormulaText({ formula }: { formula: string }) {
  return <>{formulaParts(formula).map((p, i) => (
    <span key={i} className={cn(
      p.kind === "fn" && "text-code-keyword",
      p.kind === "ref" && (p.refIndex! % 2 ? "text-status-warning" : "text-lake"),
      p.kind === "num" && "text-code-number",
      p.kind === "str" && "text-code-string",
    )}>{p.text}</span>
  ))}</>;
}

/** The formula of a hovered cell, on ink above it (AR2 "Formula hover"). */
function FormulaTip({ formula, x, y }: { formula: string; x: number; y: number }) {
  return (
    <div role="tooltip" className="pointer-events-none absolute z-10 flex h-6 items-center rounded-[6px] bg-ink px-2 type-mono whitespace-nowrap text-[var(--text-inverse)]" style={{ left: x, top: y }}>
      <span className="whitespace-pre">{formulaParts(formula).map((p, i) => (
        <span key={i} className={cn(p.kind === "ref" && (p.refIndex! % 2 ? "dark text-tile-amber" : "dark text-lake-strong"))}>{p.text}</span>
      ))}</span>
    </div>
  );
}

export type { ArtifactCursor };

/** The sheet's editor, or its table view on a tablet beside a chat (frame M6) and on a phone (M18). */
export function SheetArtifact(props: Props) {
  return props.layout === "tablet" || props.layout === "phone" ? <SheetTableView {...props} /> : <SheetEditor {...props} />;
}
